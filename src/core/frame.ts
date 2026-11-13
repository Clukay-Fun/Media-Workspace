import { faceInCrop } from "./crop";
import type { LayoutFace } from "./layout";
import type { FaceTrack } from "./lint";
import type { CropRect } from "./schema";

// 按账号版式摆人物（阶段 F，docs/decisions/0025）：从人脸检测结果算主画面的缩放和位置，
// 让人脸框落在版式规定的位置上；画面不够大时宁可脸大一点、偏一点，也不露黑边。

export type FaceBox = { x: number; y: number; w: number; h: number };

/**
 * 一段时间里人脸的代表位置（素材坐标，0–1）：每个采样取最大的那张脸，各边取中位数。
 * 中位数不怕偶尔转头、低头或误检；没有任何采样检测到脸时返回 null
 */
export function typicalFace(
  track: FaceTrack,
  ranges: { fromMs: number; toMs: number }[],
  crop?: CropRect,
): FaceBox | null {
  const boxes = track.frames.flatMap((f) => {
    if (!ranges.some((r) => f.ms >= r.fromMs && f.ms < r.toMs)) return [];
    const visible = f.boxes.flatMap((box) => {
      const face = faceInCrop(box, crop);
      return face ? [face] : [];
    });
    const big = visible.reduce<FaceBox | null>(
      (a, b) => (!a || b.w * b.h > a.w * a.h ? b : a),
      null,
    );
    return big ? [big] : [];
  });
  if (boxes.length === 0) return null;
  const med = (xs: number[]) => {
    const s = xs.toSorted((a, b) => a - b);
    return s[Math.floor((s.length - 1) / 2)] ?? 0;
  };
  const cx = med(boxes.map((b) => b.x + b.w / 2));
  const top = med(boxes.map((b) => b.y));
  const h = med(boxes.map((b) => b.h));
  const w = med(boxes.map((b) => b.w));
  return { x: cx - w / 2, y: top, w, h };
}

export type FramePlan = {
  /** 主轨片段的 transform：x / y 是画面中心的位置（像素），scale 以中心为原点 */
  transform: { x: number; y: number; scale: number };
  /** 摆好之后人脸框实际在画面上的位置（占画面比例），和目标的差 */
  face: LayoutFace;
  /** 为了不露黑边放大或挪动过：脸会比目标大或偏 */
  clamped: boolean;
};

/** 旋转后覆盖整个画布所需的最小缩放；零旋转不加安全余量以保持旧行为。 */
export function minimumScaleForRotation(
  rotationDeg: number,
  canvas: { width: number; height: number },
): number {
  if (rotationDeg === 0) return 1;
  const radians = (rotationDeg * Math.PI) / 180;
  return (
    Math.cos(radians) +
    Math.max(canvas.height / canvas.width, canvas.width / canvas.height) *
      Math.abs(Math.sin(radians)) +
    0.004
  );
}

/**
 * 算主画面的变换，让素材里的人脸框 face（素材坐标 0–1）落到 target（画面比例）上。
 * 和渲染一致：素材先等比缩放到能完整放进画面（contain）并居中，再按 transform 以中心缩放、移动
 */
export function planFrame(
  face: FaceBox,
  source: { width: number; height: number },
  canvas: { width: number; height: number },
  target: LayoutFace,
  rotationDeg = 0,
): FramePlan {
  const W = canvas.width;
  const H = canvas.height;
  const k = Math.min(W / source.width, H / source.height);
  const vw = source.width * k;
  const vh = source.height * k;
  const ox = (W - vw) / 2;
  const oy = (H - vh) / 2;
  // 人脸框在 contain 之后（变换之前）的位置，相对画面中心
  const fx = ox + (face.x + face.w / 2) * vw - W / 2;
  const fy = oy + face.y * vh - H / 2;
  const fh = face.h * vh;

  // 至少放大到盖满画面，不露黑边
  const cover = Math.max(W / vw, H / vh);
  let scale = Math.max(((target.bottom - target.top) * H) / fh, cover);
  const rotationFloor = minimumScaleForRotation(rotationDeg, canvas);
  if (rotationDeg !== 0) {
    const radians = (rotationDeg * Math.PI) / 180;
    const sin = Math.abs(Math.sin(radians));
    const cos = Math.abs(Math.cos(radians));
    // 对裁切或非同画幅素材，再按 contain 后的真实矩形求中心覆盖线；与画布同画幅时等于 s_min。
    const contentFloor = Math.max((cos * W + sin * H) / vw, (sin * W + cos * H) / vh) + 0.004;
    const rounded = Math.round(scale * 1000) / 1000;
    // 先把最终 scale 定下来，再用它夹取位置，避免夹取后缩放又降回旋转安全线以下。
    scale = Math.max(rounded, Math.ceil(Math.max(rotationFloor, contentFloor) * 1000) / 1000);
  }
  let clamped = scale > ((target.bottom - target.top) * H) / fh + 1e-9;
  let x = target.cx * W - scale * fx;
  let y = target.top * H - scale * fy;
  if (rotationDeg === 0) {
    // 零旋转沿用原有的矩形夹取，保持现有 frame 结果不变。
    const limit = (pos: number, size: number, extent: number) => {
      const half = (scale * size) / 2;
      return Math.min(half, Math.max(extent - half, pos));
    };
    const nx = limit(x, vw, W);
    const ny = limit(y, vh, H);
    if (Math.abs(nx - x) > 0.5 || Math.abs(ny - y) > 0.5) clamped = true;
    x = nx;
    y = ny;
  } else {
    // rotation 可能让目标位置的画布角落越出素材；从画布中心沿目标方向二分夹取，逐角检查。
    const radians = (rotationDeg * Math.PI) / 180;
    const cos = Math.cos(radians);
    const sin = Math.sin(radians);
    const coversCanvas = (cx: number, cy: number) => {
      for (const cornerX of [0, W]) {
        for (const cornerY of [0, H]) {
          const dx = cornerX - cx;
          const dy = cornerY - cy;
          const localX = cos * dx + sin * dy;
          const localY = -sin * dx + cos * dy;
          if (Math.abs(localX) > (scale * vw) / 2 + 1e-7) return false;
          if (Math.abs(localY) > (scale * vh) / 2 + 1e-7) return false;
        }
      }
      return true;
    };
    const targetX = x;
    const targetY = y;
    if (!coversCanvas(x, y)) {
      let lo = 0;
      let hi = 1;
      for (let i = 0; i < 40; i++) {
        const mid = (lo + hi) / 2;
        const cx = W / 2 + mid * (targetX - W / 2);
        const cy = H / 2 + mid * (targetY - H / 2);
        if (coversCanvas(cx, cy)) lo = mid;
        else hi = mid;
      }
      x = W / 2 + lo * (targetX - W / 2);
      y = H / 2 + lo * (targetY - H / 2);
      if (Math.abs(x - targetX) > 0.5 || Math.abs(y - targetY) > 0.5) clamped = true;
    }
  }
  if (rotationDeg === 0) scale = Math.round(scale * 1000) / 1000;
  const r = (v: number) => Math.round(v * 1000) / 1000;
  return {
    transform: { x: Math.round(x), y: Math.round(y), scale },
    face: {
      cx: r((x + scale * fx) / W),
      top: r((y + scale * fy) / H),
      bottom: r((y + scale * (fy + fh)) / H),
    },
    clamped,
  };
}
