import { transformAt } from "./animate";
import {
  compile,
  type FrameSpan,
  layoutMainTrack,
  mainLiftTransform,
  mainShiftAt,
  mapTimelineMs,
  type ResolvedOverlay,
} from "./compile";
import { containBox, contentBox, cropLayout, croppedSize, faceInCrop } from "./crop";
import { typicalFace } from "./frame";
import type { Layout } from "./layout";
import { estimateNaturalLines } from "./natural-wrap";
import { safeAreaFor } from "./safe-area";
import type { Project } from "./schema";
import type { TextStyle } from "./text-style";
import { frameToMs } from "./time";

export { containBox };

// 成片质检（docs/decisions/0007，借鉴 Remotion Koubo 的几何断言和 Ghost Editor 的人脸避让）：
// 不看像素，按工程数据估算每个元素在画面上占的区域，找出字太小、出安全区、放不下、互相遮挡、挡脸。
// 都是警告，不阻止导出；AI 提交后跑一遍，人在界面上也能看到。

export type Box = { x0: number; y0: number; x1: number; y1: number };

export type LintIssue = {
  code:
    | "TEXT_TOO_SMALL"
    | "TEXT_OUTSIDE_SAFE_AREA"
    | "CAPTION_OVERFLOW"
    | "TITLE_OVERFLOW"
    | "OVERLAP"
    | "FACE_COVERED"
    | "PERSON_COVERED"
    | "TOO_MANY_CARDS"
    | "FACE_OFF_LAYOUT"
    | "STYLE_NOT_LAYOUT"
    | "SPEED_NOT_LAYOUT"
    | "ZERO_FRAME_CLIP"
    | "COVER_OUT_OF_RANGE"
    | "COVER_TITLE_TRUNCATED"
    | "FONT_MISSING"
    | "FONT_FALLBACK";
  /** hint = 只是提示；安全区越界不再降级为 hint */
  level?: "hint";
  /** 有问题的条目 */
  id: string;
  /** 遮挡时，另一方的条目 ID */
  other?: string;
  /** 时间线毫秒：问题第一次出现的时刻，方便直接 preview --at 查看 */
  atMs: number;
  message: string;
};

/** 人脸采样（素材源时间），坐标是 0–1 的比例，原点在左上角 */
export type FaceTrack = {
  intervalMs: number;
  frames: { ms: number; boxes: { x: number; y: number; w: number; h: number }[] }[];
};

/** 模板画出来占的区域：text 用于安全区和字号检查，shapes（底条、卡片）只用于遮挡检查 */
export type OverlayBounds = (
  o: ResolvedOverlay,
  style: TextStyle,
) => { text: Box[]; shapes: Box[] };

export type LintOptions = {
  styles: Record<string, TextStyle>;
  overlayBounds?: OverlayBounds;
  /** 叠加层没写样式时用的样式 ID（模板的 meta.defaultStyle）；不传时按标题条 */
  overlayStyle?: (template: string) => string | undefined;
  faces?: Record<string, FaceTrack>;
  /** 1080 宽画面上的最小字号，其他宽度按比例 */
  minFontSize?: number;
  /** 账号版式（docs/decisions/0027）：有的话检查人物位置和样式是否和版式一致，通用安全区降为提示 */
  layout?: (Pick<Layout, "face" | "captionStyle" | "titleStyle"> & { speed?: number }) | null;
};

/** 横向保持原来的 0.025（约 27px）；纵向上沿偏离达到 100px 才报。 */
const FACE_X_POS_TOLERANCE = 0.025;
const FACE_Y_POS_TOLERANCE_PX = 100;
const FACE_SIZE_TOLERANCE = 0.1;

const CJK = /[⺀-鿿가-힯豈-﫿＀-￯　-〿]/;

/** 估算一段文字排版后的行数和最宽一行的宽度（不测字体，中文按一个字号宽，其他按 0.55 个） */
export function estimateLines(text: string, style: TextStyle): { lines: number; width: number } {
  const { size, letterSpacing } = style.font;
  const max = style.layout.maxWidth;
  let lines = 0;
  let widest = 0;
  for (const para of text.split("\n")) {
    const w = [...para].reduce(
      (n, c) => n + (CJK.test(c) ? size : c === " " ? size * 0.3 : size * 0.55) + letterSpacing,
      0,
    );
    lines += Math.max(1, Math.ceil(w / max - 1e-6));
    widest = Math.max(widest, Math.min(w, max));
  }
  return { lines, width: widest };
}

/** 文字块在画面上的区域（和 TextBlock 的排版规则一致） */
export function textBox(text: string, style: TextStyle, natural = false): Box {
  const { layout, font } = style;
  const wrapped = natural ? estimateNaturalLines(text, style) : null;
  const legacy = wrapped ? null : estimateLines(text, style);
  const lines = wrapped?.length ?? legacy?.lines ?? 0;
  const width = wrapped ? Math.max(0, ...wrapped.map((line) => line.width)) : (legacy?.width ?? 0);
  const shown = natural ? lines : Math.min(lines, layout.maxLines);
  const h = shown * font.size * font.lineHeight;
  const x0 =
    layout.align === "left"
      ? layout.x
      : layout.align === "right"
        ? layout.x - width
        : layout.x - width / 2;
  const y0 =
    layout.anchor === "top"
      ? layout.y
      : layout.anchor === "bottom"
        ? layout.y - h
        : layout.y - h / 2;
  return { x0, y0, x1: x0 + width, y1: y0 + h };
}

const area = (b: Box) => Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0);
const intersect = (a: Box, b: Box): Box => ({
  x0: Math.max(a.x0, b.x0),
  y0: Math.max(a.y0, b.y0),
  x1: Math.min(a.x1, b.x1),
  y1: Math.min(a.y1, b.y1),
});

type Placed = {
  id: string;
  kind: "caption" | "overlay";
  styleId: string;
  from: number;
  to: number;
  style: TextStyle;
  text: Box[];
  shapes: Box[];
  ignoreSafeArea?: boolean;
  /** 全屏卡：本来就要盖住画面，不算遮挡、挡脸 */
  full?: boolean;
  /** 半屏卡：主画面上移到位之后才算挡脸（上移的 400ms 里卡片还在淡入） */
  half?: boolean;
};

export function lintProject(project: Project, opts: LintOptions): LintIssue[] {
  const tl = compile(project);
  const { width, height, fps } = tl;
  const ms = (frame: number) => Math.round(frameToMs(frame, fps));
  const styleOf = (id: string | null, fallback: string) =>
    opts.styles[id ?? fallback] ?? opts.styles[fallback];
  const issues: LintIssue[] = [];
  const seen = new Set<string>();
  const add = (i: LintIssue) => {
    const key = `${i.code}|${i.id}|${i.other ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    issues.push(i);
  };

  const cover = project.cover;
  if (cover) {
    const durationMs = frameToMs(tl.mainEndFrame, fps);
    if (cover.atMs >= durationMs) {
      add({
        code: "COVER_OUT_OF_RANGE",
        id: "cover",
        atMs: cover.atMs,
        message: `封面时间 ${cover.atMs}ms 超出主轨时长 ${durationMs}ms，请选择主轨结束前的时间并重新导出封面`,
      });
    }
    const title = cover.title;
    if (title?.template === "title-bar" && Array.isArray(title.props.lines)) {
      const style = styleOf(
        title.style ?? null,
        opts.overlayStyle?.(title.template) ?? "title-bar-yellow",
      );
      const lines = title.props.lines;
      if (style && lines.every((line): line is string => typeof line === "string")) {
        const text = lines.join("\n");
        const estimated = estimateNaturalLines(text, style).length;
        if (estimated > style.layout.maxLines) {
          add({
            code: "COVER_TITLE_TRUNCATED",
            id: "cover",
            atMs: cover.atMs,
            message: `封面标题估计要排 ${estimated} 行，超过建议的 ${style.layout.maxLines} 行；文字不会裁掉，请检查排版`,
          });
        }
      }
    }
  }

  for (const warning of tl.warnings) {
    if (warning.code === "ZERO_FRAME_CLIP") {
      const id = warning.path.slice("tracks.main.".length);
      const segment = layoutMainTrack(project).find((s) => s.clip.id === id);
      add({
        code: warning.code,
        id,
        atMs: Math.round(segment?.startMs ?? 0),
        message: warning.message,
      });
    }
  }

  // 1. 每个元素占的区域
  const placed: Placed[] = [];
  for (const c of tl.captions) {
    if (c.hidden) continue;
    const styleId = c.style ?? "caption-word-yellow";
    const st = styleOf(c.style, "caption-word-yellow");
    if (!st) continue;
    // 有卡片时字幕不显示（v7）：只检查没有卡片的那几段
    const box = textBox(c.text, st, true);
    for (const s of spansOutside(c.from, c.from + c.durationInFrames, tl.cardSpans)) {
      placed.push({
        id: c.id,
        kind: "caption",
        styleId,
        from: s.from,
        to: s.to,
        style: st,
        text: [box],
        shapes: [],
      });
    }
    // 日常字幕的普惠体 600：实测汉字 advance 为 0.984em；只对该固定规格做单行检查。
    const daily =
      st.font.family === "alibaba-puhuiti-3" &&
      st.font.weight === 600 &&
      st.font.size === 94 &&
      st.font.letterSpacing === 0 &&
      st.layout.maxWidth === 840 &&
      st.box === null &&
      st.stroke?.width === 3 &&
      st.stroke.color.toUpperCase() === "#000000";
    const hanOrEmoji = /^[\p{Script=Han}\p{Extended_Pictographic}]+$/u.test(c.text);
    const measuredEm = [...c.text].reduce(
      (sum, char) => sum + (/\p{Script=Han}/u.test(char) ? 0.984 : 1),
      0,
    );
    // 对纯汉字及 emoji 的日常字幕按实测字宽估算；其他内容沿用原来的自然折行估计。
    const lines =
      daily && hanOrEmoji
        ? Math.max(1, Math.ceil((measuredEm * st.font.size) / st.layout.maxWidth - 1e-6))
        : estimateNaturalLines(c.text, st).length;
    const maxLines = daily ? 1 : st.layout.maxLines;
    if (lines > maxLines) {
      add({
        code: "CAPTION_OVERFLOW",
        id: c.id,
        atMs: ms(c.from),
        message: `字幕「${c.text}」估计要排 ${lines} 行，超过建议的 ${maxLines} 行；文字不会裁掉，请检查排版`,
      });
    }
  }
  for (const o of tl.overlays) {
    if (o.hidden) continue;
    const styleId = o.style ?? opts.overlayStyle?.(o.template) ?? "title-bar-yellow";
    const st = styleOf(styleId, "title-bar-yellow");
    if (!st) continue;
    if (
      o.template === "title-bar" &&
      Array.isArray(o.props.lines) &&
      o.props.lines.every((line) => typeof line === "string")
    ) {
      const text = o.props.lines.join("\n");
      const lines = estimateNaturalLines(text, st).length;
      if (lines > st.layout.maxLines)
        add({
          code: "TITLE_OVERFLOW",
          id: o.id,
          atMs: ms(o.from),
          message: `顶部标题「${text}」估计要排 ${lines} 行，超过建议的 ${st.layout.maxLines} 行；文字不会裁掉，请检查排版`,
        });
    }
    const b = opts.overlayBounds?.(o, st) ?? { text: [], shapes: [] };
    placed.push({
      id: o.id,
      kind: "overlay",
      styleId,
      from: o.from,
      to: o.from + o.durationInFrames,
      style: st,
      ...b,
      ignoreSafeArea: o.template === "title-bar",
      full: o.size === "full",
      half: o.size === "half",
    });
  }

  // 卡片太多：30 秒以内最多 2 张，之后每 15 秒多 1 张（Grok 的口播卡片调研）
  const cards = tl.overlays.filter((o) => o.size !== null && !o.hidden);
  const maxCards = Math.max(2, Math.floor(frameToMs(tl.mainEndFrame, fps) / 15_000));
  const extra = cards.toSorted((a, b) => a.from - b.from)[maxCards];
  if (extra) {
    add({
      code: "TOO_MANY_CARDS",
      id: extra.id,
      atMs: ms(extra.from),
      message: `卡片有 ${cards.length} 张，这么长的视频最多 ${maxCards} 张，挑最要紧的留下`,
    });
  }

  // 2. 字号和安全区
  // 按短边换算：横屏 1920×1080 和竖屏 1080×1920 全屏看时字一样大
  const min = (opts.minFontSize ?? 40) * (Math.min(width, height) / 1080);
  const safe = safeAreaFor(width, height);
  const outside = new Map<string, { count: number; out: string }>();
  const inner: Box = {
    x0: safe.left,
    y0: safe.top,
    x1: width - safe.right,
    y1: height - safe.bottom,
  };
  for (const p of placed) {
    if (p.style.font.size < min && p.text.length > 0) {
      add({
        code: "TEXT_TOO_SMALL",
        id: p.id,
        atMs: ms(p.from),
        message: `字号 ${p.style.font.size} 偏小，手机上看不清（建议不小于 ${Math.round(min)}）`,
      });
    }
    for (const b of p.text) {
      if (p.ignoreSafeArea) continue;
      const out = [
        b.x0 < inner.x0 - 1 && `左边 ${Math.round(inner.x0 - b.x0)}px`,
        b.x1 > inner.x1 + 1 && `右边 ${Math.round(b.x1 - inner.x1)}px`,
        b.y0 < inner.y0 - 1 && `上边 ${Math.round(inner.y0 - b.y0)}px`,
        b.y1 > inner.y1 + 1 && `下边 ${Math.round(b.y1 - inner.y1)}px`,
      ].filter(Boolean);
      if (out.length === 0) continue;
      // 字幕出界通常是样式（maxWidth、位置）的问题，同一样式只报第一条，免得每句都报一遍
      if (p.kind === "caption") {
        const g = outside.get(p.styleId);
        if (g) {
          g.count++;
          continue;
        }
        outside.set(p.styleId, { count: 1, out: out.join("、") });
      }
      add({
        code: "TEXT_OUTSIDE_SAFE_AREA",
        id: p.id,
        atMs: ms(p.from),
        message: `文字超出了视频号安全区（${out.join("、")}），可能被平台的按钮或标题挡住`,
      });
    }
  }
  for (const [styleId, g] of outside) {
    if (g.count < 2) continue;
    const i = issues.find(
      (x) =>
        x.code === "TEXT_OUTSIDE_SAFE_AREA" &&
        placed.find((p) => p.id === x.id)?.styleId === styleId,
    );
    if (i)
      i.message += opts.layout
        ? `；用样式「${styleId}」的字幕共 ${g.count} 条`
        : `；用样式「${styleId}」的字幕共 ${g.count} 条有同样的问题，建议调整样式的 maxWidth 或位置`;
  }

  // 画面元素（图片、画中画）：按 contain 后的真实画面区域算，带关键帧的会动
  const step = Math.max(1, Math.round((fps * 500) / 1000));
  const visuals: { id: string; from: number; to: number; box: Box }[] = [];
  for (const v of [...tl.images, ...tl.videos.filter((x) => !x.main && x.kind === "video")]) {
    if (v.hidden) continue;
    const content = contentBox(
      { width, height },
      v.sourceSize ?? project.assets[v.asset]?.probe,
      v.crop,
    );
    const end = v.from + v.durationInFrames;
    // 每 0.5 秒一次，再加上每个关键帧的时刻和最后一帧，停在关键帧上的位置不会漏掉
    const frames = new Set<number>([end - 1]);
    for (let f = v.from; f < end; f += step) frames.add(f);
    for (const k of v.keyframes) if (k.frame < v.durationInFrames) frames.add(v.from + k.frame);
    for (const f of [...frames].sort((a, b) => a - b)) {
      const t = transformAt(v.transform, v.keyframes, f - v.from);
      const map = (x: number, y: number) => ({
        x: t.x + t.scale * (x - width / 2),
        y: t.y + t.scale * (y - height / 2),
      });
      const a0 = map(content.x0, content.y0);
      const a1 = map(content.x1, content.y1);
      visuals.push({
        id: v.id,
        from: f,
        to: f + 1,
        box: { x0: a0.x, y0: a0.y, x1: a1.x, y1: a1.y },
      });
    }
  }

  // 3. 同时出现的元素互相遮挡（文字压文字、文字压卡片）
  for (let i = 0; i < placed.length; i++) {
    for (let j = i + 1; j < placed.length; j++) {
      const a = placed[i] as Placed;
      const b = placed[j] as Placed;
      if (a.id === b.id || a.full || b.full) continue;
      const from = Math.max(a.from, b.from);
      if (from >= Math.min(a.to, b.to)) continue;
      const hit = [...a.text, ...a.shapes].some((x) =>
        [...b.text, ...b.shapes].some((y) => area(intersect(x, y)) > 0),
      );
      // 只有至少一方有文字被压住才算（两个底条叠在一起不一定是问题）
      const textHit =
        a.text.some((x) => [...b.text, ...b.shapes].some((y) => area(intersect(x, y)) > 0)) ||
        b.text.some((x) => [...a.text, ...a.shapes].some((y) => area(intersect(x, y)) > 0));
      if (hit && textHit) {
        add({
          code: "OVERLAP",
          id: b.id,
          other: a.id,
          atMs: ms(from),
          message: `「${b.id}」和「${a.id}」同时出现时位置重叠`,
        });
      }
    }
  }

  // 图片、画中画压住字幕或标题的文字（画面元素之间、压住卡片底条不算）
  for (const v of visuals) {
    for (const p of placed) {
      if (Math.max(v.from, p.from) >= Math.min(v.to, p.to)) continue;
      if (p.text.some((x) => area(intersect(x, v.box)) > 0)) {
        add({
          code: "OVERLAP",
          id: v.id,
          other: p.id,
          atMs: ms(Math.max(v.from, p.from)),
          message: `「${v.id}」挡住了「${p.id}」的文字`,
        });
      }
    }
  }

  // 4. 挡脸：按人脸采样，把素材坐标换算到画面上（主轨片段的缩放和位移）
  if (opts.faces) {
    const segs = layoutMainTrack(project);
    const mains = tl.videos.filter((v) => v.main);
    const covering = [
      ...placed
        .filter((p) => !p.full)
        .map((p) => ({
          id: p.id,
          from: p.from,
          to: p.to,
          half: p.half === true,
          boxes: [...p.text, ...p.shapes],
        })),
      ...visuals.map((v) => ({ id: v.id, from: v.from, to: v.to, half: false, boxes: [v.box] })),
    ];
    for (const p of covering) {
      const boxes = p.boxes;
      for (let f = p.from; f < p.to; f += step) {
        if (p.half && mainShiftAt(tl.mainShifts, f) < 1) continue;
        const src = mapTimelineMs(segs, frameToMs(f, fps));
        if (!src) continue;
        const track = opts.faces[src.asset];
        const v = mains.find((x) => x.id === src.clip);
        if (!track || !v) continue;
        const sample = nearest(track, src.srcMs);
        if (!sample) continue;
        const a = project.assets[src.asset];
        const sw = a?.probe?.width ?? width;
        const sh = a?.probe?.height ?? height;
        const source = croppedSize({ width: sw, height: sh }, v.crop);
        const t = transformAt(v.transform, v.keyframes, f - v.from);
        const k = Math.min(width / source.width, height / source.height);
        const ox = (width - source.width * k) / 2;
        const oy = (height - source.height * k) / 2;
        // 半屏卡出现时主画面整体上移并略放大（v7，见 mainLiftTransform）
        const m = mainLiftTransform(tl, f);
        const toCanvas = (nx: number, ny: number) => ({
          x:
            width / 2 +
            m.scale * (t.x + t.scale * (ox + nx * source.width * k - width / 2) - width / 2),
          y: m.scale * (t.y + t.scale * (oy + ny * source.height * k - height / 2)) - m.lift,
        });
        for (const rawFace of sample.boxes) {
          const fb = faceInCrop(rawFace, v.crop);
          if (!fb) continue;
          const a0 = toCanvas(fb.x, fb.y);
          const a1 = toCanvas(fb.x + fb.w, fb.y + fb.h);
          const face: Box = { x0: a0.x, y0: a0.y, x1: a1.x, y1: a1.y };
          const covered = boxes.reduce((n, b) => n + area(intersect(face, b)), 0);
          if (area(face) > 0 && covered / area(face) > 0.25) {
            add({
              code: "FACE_COVERED",
              id: p.id,
              atMs: ms(f),
              message: `「${p.id}」挡住了人脸（约 ${Math.round((covered / area(face)) * 100)}%）`,
            });
          }
          if (p.half && area(face) > 0) {
            const faceWidth = face.x1 - face.x0;
            const faceHeight = face.y1 - face.y0;
            const upperBody: Box = {
              x0: Math.max(0, face.x0 - faceWidth * 0.5),
              x1: Math.min(width, face.x1 + faceWidth * 0.5),
              y0: face.y1,
              y1: Math.min(height, face.y1 + faceHeight * 1.5),
            };
            const bodyCovered = boxes.reduce((n, b) => n + area(intersect(upperBody, b)), 0);
            if (area(upperBody) > 0 && bodyCovered / area(upperBody) > 0.2) {
              add({
                code: "PERSON_COVERED",
                id: p.id,
                atMs: ms(f),
                message: `半屏卡「${p.id}」遮住了人物上半身，建议改用小卡或调整构图`,
              });
            }
          }
        }
      }
    }
  }
  // 5. 账号版式：人物位置、标题和字幕样式
  const layout = opts.layout;
  if (layout?.face && opts.faces) {
    const target = layout.face;
    const mains = tl.videos.filter((v) => v.main);
    for (const seg of layoutMainTrack(project)) {
      const clip = seg.clip;
      if (clip.type !== "clip") continue;
      const track = opts.faces[clip.asset];
      const v = mains.find((x) => x.id === clip.id);
      const a = project.assets[clip.asset];
      if (!track || !v || !a?.probe?.width || !a.probe.height) continue;
      const face = typicalFace(track, [{ fromMs: clip.inMs, toMs: clip.outMs }], clip.crop);
      if (!face) continue;
      const source = croppedSize({ width: a.probe.width, height: a.probe.height }, clip.crop);
      const t = transformAt(v.transform, v.keyframes, Math.round(v.durationInFrames / 2));
      const k = Math.min(width / source.width, height / source.height);
      const ox = (width - source.width * k) / 2;
      const oy = (height - source.height * k) / 2;
      const cx =
        (t.x + t.scale * (ox + (face.x + face.w / 2) * source.width * k - width / 2)) / width;
      const top = (t.y + t.scale * (oy + face.y * source.height * k - height / 2)) / height;
      const h = (t.scale * face.h * source.height * k) / height;
      const want = target.bottom - target.top;
      const off = [
        Math.abs(cx - target.cx) > FACE_X_POS_TOLERANCE &&
          `${cx < target.cx ? "偏左" : "偏右"} ${Math.round(Math.abs(cx - target.cx) * width)}px`,
        Math.abs(top - target.top) * height >= FACE_Y_POS_TOLERANCE_PX - 1e-6 &&
          `${top < target.top ? "偏上" : "偏下"} ${Math.round(Math.abs(top - target.top) * height)}px`,
        Math.abs(h / want - 1) > FACE_SIZE_TOLERANCE &&
          `脸${h > want ? "大" : "小"}了 ${Math.round(Math.abs(h / want - 1) * 100)}%`,
      ].filter(Boolean);
      if (off.length === 0) continue;
      add({
        code: "FACE_OFF_LAYOUT",
        id: clip.id,
        atMs: ms(v.from),
        message: `人物位置和账号版式不一致（${off.join("、")}），用 mw frame 按版式重新摆`,
      });
    }
  }
  if (layout?.speed !== undefined) {
    const want = layout.speed;
    const clip = layoutMainTrack(project)
      .map((s) => s.clip)
      .find((c) => c.type === "clip" && Math.abs(c.speed - want) > 0.001);
    if (clip && clip.type === "clip") {
      add({
        code: "SPEED_NOT_LAYOUT",
        id: clip.id,
        atMs: 0,
        message: `主轨片段的倍速是 ${clip.speed}，账号设置是 ${want}（人没特别要求时用账号设置）`,
        level: "hint",
      });
    }
  }
  if (layout?.captionStyle) {
    const c = tl.captions.find(
      (x) => !x.hidden && (x.style ?? "caption-word-yellow") !== layout.captionStyle,
    );
    if (c) {
      add({
        code: "STYLE_NOT_LAYOUT",
        id: c.id,
        atMs: ms(c.from),
        message: `字幕用的样式「${c.style ?? "caption-word-yellow"}」不是账号版式规定的「${layout.captionStyle}」`,
        level: "hint",
      });
    }
  }
  if (layout?.titleStyle) {
    const o = tl.overlays.find(
      (x) =>
        !x.hidden &&
        x.template === "title-bar" &&
        (x.style ?? "title-bar-yellow") !== layout.titleStyle,
    );
    if (o) {
      add({
        code: "STYLE_NOT_LAYOUT",
        id: o.id,
        atMs: ms(o.from),
        message: `标题条用的样式「${o.style ?? "title-bar-yellow"}」不是账号版式规定的「${layout.titleStyle}」`,
        level: "hint",
      });
    }
  }

  return issues.toSorted((a, b) => a.atMs - b.atMs);
}

function nearest(track: FaceTrack, ms: number): FaceTrack["frames"][number] | null {
  let best: FaceTrack["frames"][number] | null = null;
  for (const f of track.frames) {
    if (Math.abs(f.ms - ms) > track.intervalMs) continue;
    if (!best || Math.abs(f.ms - ms) < Math.abs(best.ms - ms)) best = f;
  }
  return best;
}

/** [from, to) 去掉 spans 之后剩下的几段（spans 已排序、不重叠） */
function spansOutside(from: number, to: number, spans: FrameSpan[]): FrameSpan[] {
  const out: FrameSpan[] = [];
  let cur = from;
  for (const s of spans) {
    if (s.to <= cur || s.from >= to) continue;
    if (s.from > cur) out.push({ from: cur, to: s.from });
    cur = Math.max(cur, s.to);
  }
  if (cur < to) out.push({ from: cur, to });
  return out;
}
