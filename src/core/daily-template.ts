import { z } from "zod";
import type { Op } from "./ops";
import { BUILTIN_STYLES } from "./presets";
import type { Project } from "./schema";
import { Canvas, Transition } from "./schema";
import { Color, TextStyle } from "./text-style";

const Band = z.strictObject({ color: Color, top: z.number(), height: z.number().positive() });
export const DailyTemplate = z.strictObject({
  id: z.string().min(1),
  canvas: Canvas,
  styles: z.strictObject({ title: TextStyle, caption: TextStyle, cover: TextStyle }),
  titleBar: Band,
  coverBand: Band,
  captions: z.strictObject({
    maxChars: z.number().int().positive(),
    maxWidth: z.number().positive(),
  }),
  coverFit: z.strictObject({ stepPx: z.number().positive(), minPx: z.number().positive() }),
  trim: z.strictObject({
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().nonnegative(),
  }),
  outro: z.strictObject({ transitionIn: Transition, gainDb: z.number().min(-60).max(20) }),
  delivery: z.strictObject({
    directoryTemplate: z.string().min(1),
    videoExt: z.string().min(1),
    coverExt: z.string().min(1),
    subtitleExt: z.string().min(1),
  }),
  speed: z.literal(1),
});
export type DailyTemplate = z.infer<typeof DailyTemplate>;

const title = TextStyle.parse({
  font: { family: "source-han-serif-sc", weight: 900, size: 96, lineHeight: 1.22 },
  fill: "#F9E115",
  stroke: { color: "#000000", width: 4 },
  shadow: { color: "#00000080", blur: 10, x: 4, y: 4 },
  layout: { x: 540, y: 254, maxWidth: 960 },
});
const captionBase = BUILTIN_STYLES["caption-word-yellow"];
export const DEFAULT_DAILY_TEMPLATE: DailyTemplate = DailyTemplate.parse({
  id: "daily-speaking-v1",
  canvas: { width: 1080, height: 1920, fps: 30 },
  styles: {
    title,
    caption: {
      ...captionBase,
      font: { ...captionBase.font, size: 94, lineHeight: 1.2 },
      fill: "#FFFFFF",
      stroke: { color: "#000000", width: 3 },
      shadow: { color: "#00000099", blur: 8, x: 4, y: 4 },
      box: null,
      layout: { ...captionBase.layout, x: 540, y: 1207, maxWidth: 840 },
      highlight: { ...captionBase.highlight, fill: "#F5FA21" },
      animation: { ...captionBase.animation, unit: "char" },
    },
    cover: {
      ...title,
      font: { ...title.font, size: 120 },
      stroke: { color: "#000000", width: 5 },
      shadow: { color: "#00000080", blur: 12.5, x: 5, y: 5 },
      layout: { ...title.layout, x: 540, y: 1248, maxWidth: 1040 },
    },
  },
  titleBar: { color: "#00000099", top: 110, height: 289 },
  coverBand: { color: "#00000099", top: 1068, height: 360 },
  captions: { maxChars: 9, maxWidth: 840 },
  coverFit: { stepPx: 4, minPx: 96 },
  trim: { startMs: 0, endMs: 0 },
  outro: { transitionIn: { type: "fade", durationMs: 300 }, gainDb: 0 },
  delivery: {
    directoryTemplate: "{date}",
    videoExt: ".mp4",
    coverExt: ".png",
    subtitleExt: ".srt",
  },
  speed: 1,
});

/** 由调用方提供字体实测宽度；最小字号仍放不下时明确报错。 */
export function fitDailyCoverFont(
  template: DailyTemplate,
  measure: (size: number) => number,
): number {
  for (
    let size = template.styles.cover.font.size;
    size >= template.coverFit.minPx;
    size -= template.coverFit.stepPx
  ) {
    const width = measure(size);
    if (!Number.isFinite(width) || width < 0) throw new Error("封面文字宽度无效");
    if (width <= template.styles.cover.layout.maxWidth) return size;
  }
  throw new Error("封面标题在最小字号仍超出框宽");
}

/** 实际的素材、取帧和字号测量由调用方提供；不写入工程格式以外的策略。 */
export function planDailyTemplate(
  project: Project,
  template: DailyTemplate,
  options: {
    titleLines: [string, string];
    coverAtMs: number;
    outroAsset?: string;
    coverFontSize?: number;
  },
): Op[] {
  const size = options.coverFontSize ?? template.styles.cover.font.size;
  const initial = template.styles.cover.font.size;
  if (
    size < template.coverFit.minPx ||
    size > initial ||
    (initial - size) % template.coverFit.stepPx !== 0
  ) {
    throw new Error("封面字号必须从默认字号按步长递减且不低于最小值");
  }
  const styles = {
    "daily-title": template.styles.title,
    "daily-caption": template.styles.caption,
    "daily-cover": { ...template.styles.cover, font: { ...template.styles.cover.font, size } },
  };
  const ops: Op[] = [
    { op: "canvas.update", set: template.canvas },
    ...Object.entries(styles).map(
      ([id, style]): Op =>
        project.styles[id]
          ? { op: "style.update", id, set: style }
          : { op: "style.add", id, style },
    ),
    { op: "track.update", id: "captions", set: { style: "daily-caption" } },
    {
      op: "item.add",
      track: "titles",
      item: {
        id: "daily-title-overlay",
        template: "title-bar",
        at: { ms: 0 },
        durationMs: "toEnd",
        style: "daily-title",
        props: { lines: options.titleLines, bar: template.titleBar },
      },
    },
    {
      op: "cover.update",
      set: {
        atMs: options.coverAtMs,
        title: {
          template: "title-bar",
          style: "daily-cover",
          props: { lines: options.titleLines, bar: template.coverBand },
        },
      },
    },
  ];
  if (options.outroAsset)
    ops.push({ op: "outro.set", outro: { asset: options.outroAsset, ...template.outro } });
  return ops;
}
