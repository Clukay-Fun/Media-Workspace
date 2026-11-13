import { describe, expect, it } from "vitest";
import { minimumScaleForRotation, planFrame, typicalFace } from "./frame";

const portrait = { width: 1080, height: 1920 };
const target = { cx: 0.5, top: 0.36, bottom: 0.5 };

describe("人脸代表位置", () => {
  it("只看片段范围内的采样，每帧取最大的脸，取中位数（不怕偶尔误检）", () => {
    const face = (x: number, y: number) => ({ x, y, w: 0.2, h: 0.12 });
    const track = {
      intervalMs: 500,
      frames: [
        { ms: 250, boxes: [face(0.4, 0.38)] },
        { ms: 750, boxes: [face(0.4, 0.39), { x: 0.9, y: 0.9, w: 0.01, h: 0.01 }] },
        { ms: 1250, boxes: [face(0.1, 0.1)] },
        { ms: 1750, boxes: [face(0.42, 0.4)] },
        { ms: 2250, boxes: [] },
        { ms: 9000, boxes: [face(0, 0)] },
      ],
    };
    const b = typicalFace(track, [{ fromMs: 0, toMs: 2500 }]);
    expect(b?.y).toBeCloseTo(0.38);
    expect((b?.x ?? 0) + (b?.w ?? 0) / 2).toBeCloseTo(0.5);
    expect(typicalFace(track, [{ fromMs: 3000, toMs: 4000 }])).toBeNull();
  });

  it("只统计裁切后可见的人脸，并把部分可见的人脸换到裁切坐标", () => {
    const track = {
      intervalMs: 500,
      frames: [
        {
          ms: 250,
          boxes: [
            { x: 0.1, y: 0.2, w: 0.2, h: 0.2 },
            { x: 0.45, y: 0.3, w: 0.2, h: 0.2 },
          ],
        },
      ],
    };
    const face = typicalFace(track, [{ fromMs: 0, toMs: 1000 }], {
      x: 0.5,
      y: 0,
      width: 0.5,
      height: 1,
    });
    expect(face).toEqual({ x: 0, y: 0.3, w: 0.3, h: 0.2 });
  });
});

describe("按版式摆人物", () => {
  it("放大并移动，让人脸框落在目标位置", () => {
    const plan = planFrame({ x: 0.45, y: 0.4, w: 0.1, h: 0.1 }, portrait, portrait, target);
    expect(plan).toEqual({
      transform: { x: 540, y: 960, scale: 1.4 },
      face: target,
      clamped: false,
    });
  });

  it("不露黑边：要缩小时停在刚好盖满，要挪出边时停在边上", () => {
    const small = planFrame({ x: 0.4, y: 0.3, w: 0.2, h: 0.3 }, portrait, portrait, target);
    expect(small.transform).toEqual({ x: 540, y: 960, scale: 1 });
    expect(small.clamped).toBe(true);
    // 脸在素材最左边：放大后也不能把画面左边挪进来
    const edge = planFrame({ x: 0, y: 0.4, w: 0.1, h: 0.1 }, portrait, portrait, target);
    const half = (edge.transform.scale * 1080) / 2;
    expect(edge.transform.x).toBeCloseTo(half, 0);
    expect(edge.clamped).toBe(true);
    expect(edge.face.cx).toBeLessThan(target.cx);
  });

  it("横屏素材放进竖屏：至少放大到盖满画面", () => {
    const plan = planFrame(
      { x: 0.45, y: 0.3, w: 0.1, h: 0.2 },
      { width: 1920, height: 1080 },
      portrait,
      target,
    );
    // contain 之后高 607.5，要盖满 1920 高至少放大 3.16 倍
    expect(plan.transform.scale).toBeGreaterThanOrEqual(3.16);
  });

  it("旋转安全缩放公式按角度计算，并对零角度保持旧值", () => {
    expect(minimumScaleForRotation(0, portrait)).toBe(1);
    expect(minimumScaleForRotation(1, portrait)).toBeCloseTo(1.034874, 6);
    expect(minimumScaleForRotation(1.239124, portrait)).toBeCloseTo(1.042211, 6);
    expect(minimumScaleForRotation(5, portrait)).toBeCloseTo(1.155138, 6);
  });

  it("旋转时 scale 不低于安全线，约 1° 时画布四角仍落在素材内", () => {
    const rotationDeg = 1;
    const coversCanvas = (plan: ReturnType<typeof planFrame>) => {
      const radians = (rotationDeg * Math.PI) / 180;
      const cos = Math.cos(radians);
      const sin = Math.sin(radians);
      for (const x of [0, portrait.width]) {
        for (const y of [0, portrait.height]) {
          const dx = x - plan.transform.x;
          const dy = y - plan.transform.y;
          const sourceX = (cos * dx + sin * dy) / plan.transform.scale;
          const sourceY = (-sin * dx + cos * dy) / plan.transform.scale;
          expect(Math.abs(sourceX)).toBeLessThanOrEqual(portrait.width / 2);
          expect(Math.abs(sourceY)).toBeLessThanOrEqual(portrait.height / 2);
        }
      }
    };

    const centered = planFrame(
      { x: 0.4, y: 0.3647, w: 0.2, h: 0.14 },
      portrait,
      portrait,
      { cx: 0.5, top: 0.36, bottom: 0.5 },
      rotationDeg,
    );
    expect(centered.transform.scale).toBeGreaterThanOrEqual(
      minimumScaleForRotation(rotationDeg, portrait),
    );
    coversCanvas(centered);

    const edge = planFrame(
      { x: 0, y: 0.3647, w: 0.2, h: 0.14 },
      portrait,
      portrait,
      { cx: 0.5, top: 0.36, bottom: 0.5 },
      rotationDeg,
    );
    expect(edge.clamped).toBe(true);
    coversCanvas(edge);
  });

  it("带旋转角 frame 时把 scale 设到计算出的安全线", () => {
    const plan = planFrame(
      { x: 0.4, y: 0.3, w: 0.2, h: 0.3 },
      portrait,
      portrait,
      target,
      -1.239124,
    );
    expect(plan.transform.scale).toBeGreaterThanOrEqual(
      minimumScaleForRotation(-1.239124, portrait),
    );
  });
});
