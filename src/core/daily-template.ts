import { z } from "zod";
import type { Op } from "./ops";
import { BUILTIN_STYLES } from "./presets";
import type { Project } from "./schema";
import { Canvas, Outro } from "./schema";
import { Color, TextStyle } from "./text-style";

const Band = z.strictObject({ color: Color, top: z.number(), height: z.number().positive() });
export const DailyTemplate = z.strictObject({
  id: z.string().min(1),
  inputs: z.strictObject({ folder: z.string().min(1) }).optional(),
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
    mode: z.literal("edges"),
    keepMs: z.number().int().nonnegative().nullable(),
    outroGapMs: z.number().int().nonnegative().default(160),
  }),
  outro: z.strictObject({
    enabled: z.literal(true),
    source: z.literal("account-outro-json"),
    maxCount: z.literal(1),
  }),
  delivery: z.strictObject({
    directoryTemplate: z.string().min(1),
    workDirectoryTemplate: z.string().min(1),
    filenameTemplate: z.literal("{directoryName}{extension}"),
    workFiles: z.tuple([
      z.literal("project"),
      z.literal("logs"),
      z.literal("report"),
      z.literal("cover-png"),
    ]),
    overwriteExisting: z.literal(false),
    videoExt: z.literal(".mp4"),
    coverExt: z.literal(".jpg"),
    subtitleExt: z.literal(".srt"),
    cover: z.strictObject({
      width: z.literal(1080),
      height: z.literal(1920),
      source: z.literal("work-png"),
      ffmpegQuality: z.literal(2),
    }),
    subtitle: z.strictObject({
      encoding: z.literal("utf-8"),
      punctuation: z.literal("only-enumeration-comma"),
      timeline: z.literal("final-with-cover-offset"),
      scope: z.literal("main-video-only"),
    }),
  }),
  steps: z.tuple([z.literal("export-cover-from-untrimmed-timeline"), z.literal("trim-edges")]),
  speed: z.number().min(0.5).max(2).default(1),
});
export type DailyTemplate = z.infer<typeof DailyTemplate>;

const title = TextStyle.parse({
  font: { family: "source-han-serif-sc", weight: 900, size: 64, lineHeight: 1.22 },
  fill: "#F9E115",
  stroke: { color: "#000000", width: 4 },
  shadow: { color: "#00000080", blur: 10, x: 4, y: 4 },
  layout: { x: 540, y: 254, maxWidth: 960, maxLines: 3 },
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
  titleBar: { color: "#000000A3", top: 110, height: 303 },
  coverBand: { color: "#00000099", top: 1068, height: 360 },
  captions: { maxChars: 9, maxWidth: 840 },
  coverFit: { stepPx: 4, minPx: 72 },
  trim: { mode: "edges", keepMs: null, outroGapMs: 160 },
  outro: { enabled: true, source: "account-outro-json", maxCount: 1 },
  delivery: {
    directoryTemplate: "/Users/clukay/Desktop/原片/{date}-{title}",
    workDirectoryTemplate: "~/MediaWorkspace/runs/{date}-{timestamp}",
    filenameTemplate: "{directoryName}{extension}",
    workFiles: ["project", "logs", "report", "cover-png"],
    overwriteExisting: false,
    videoExt: ".mp4",
    coverExt: ".jpg",
    subtitleExt: ".srt",
    cover: { width: 1080, height: 1920, source: "work-png", ffmpegQuality: 2 },
    subtitle: {
      encoding: "utf-8",
      punctuation: "only-enumeration-comma",
      timeline: "final-with-cover-offset",
      scope: "main-video-only",
    },
  },
  steps: ["export-cover-from-untrimmed-timeline", "trim-edges"],
  speed: 1,
});

/** 日期与两行标题构成交付名称，仅去除路径不允许的字符。 */
export function dailyDeliveryName(date: string, titleLines: readonly [string, string]): string {
  if (!/^\d{8}$/.test(date)) throw new Error("日期必须是八位数字");
  const title = titleLines.join("").replace(/[:/\\\x00-\x1f\x7f-\x9f]/g, "");
  if (!title) throw new Error("标题去除路径非法字符后为空");
  return `${date}-${title}`;
}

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
    outro?: z.infer<typeof Outro>;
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
  if (options.outro) ops.push({ op: "outro.set", outro: options.outro });
  return ops;
}
