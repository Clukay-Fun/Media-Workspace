import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DailyTemplate,
  DEFAULT_DAILY_TEMPLATE,
  dailyDeliveryName,
  fitDailyCoverFont,
  planDailyTemplate,
} from "../core/daily-template";
import { validate } from "../core/validate";
import { ensureDailyTemplate, loadDailyTemplate } from "./daily-template";
import { applyToProject, initProject, loadProject } from "./store";

describe("每日模板", () => {
  it("默认值与规格完全一致", () => {
    const plain = {
      gradient: null,
      glow: null,
      box: null,
      highlight: null,
      timing: { leadMs: 0, tailMs: 0, handoff: "cut" },
      animation: { in: null, unit: "line", stagger: "spread", inSlot: null, out: null, loop: null },
    };
    const layout = { anchor: "center", maxLines: 2, align: "center" };
    const title = {
      ...plain,
      font: {
        family: "source-han-serif-sc",
        fallback: [],
        weight: 900,
        size: 64,
        letterSpacing: 0,
        lineHeight: 1.22,
      },
      fill: "#F9E115",
      stroke: { color: "#000000", width: 4 },
      shadow: { color: "#00000080", blur: 10, x: 4, y: 4 },
      layout: { ...layout, x: 540, y: 254, maxWidth: 960, maxLines: 3 },
    };
    expect(DEFAULT_DAILY_TEMPLATE).toEqual({
      id: "daily-speaking-v1",
      canvas: { width: 1080, height: 1920, fps: 30, background: "#000000" },
      styles: {
        title,
        caption: {
          ...plain,
          font: {
            family: "alibaba-puhuiti-3",
            fallback: ["noto-sans-sc"],
            weight: 600,
            size: 94,
            letterSpacing: 0,
            lineHeight: 1.2,
          },
          fill: "#FFFFFF",
          stroke: { color: "#000000", width: 3 },
          shadow: { color: "#00000099", blur: 8, x: 4, y: 4 },
          layout: { ...layout, x: 540, y: 1207, maxWidth: 840 },
          highlight: {
            mode: "current",
            fill: "#F5FA21",
            stroke: null,
            scale: 1,
            anim: "none",
            marker: null,
            underline: null,
            activeBox: null,
            gradient: null,
            glow: null,
          },
          animation: {
            in: { preset: "fade", durationMs: 300, easing: "ease-out" },
            unit: "char",
            stagger: { fraction: 0.75 },
            inSlot: 0.6,
            out: null,
            loop: null,
          },
        },
        cover: {
          ...title,
          font: { ...title.font, size: 120 },
          stroke: { color: "#000000", width: 5 },
          shadow: { color: "#00000080", blur: 12.5, x: 5, y: 5 },
          layout: { ...title.layout, y: 1248, maxWidth: 1040 },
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
  });
  it("交付名称拼接标题并仅去除路径非法字符", () => {
    expect(dailyDeliveryName("20261117", ["股权转让或分红的钱", "可以汇出吗"])).toBe(
      "20261117-股权转让或分红的钱可以汇出吗",
    );
    expect(dailyDeliveryName("20261117", ["保留 空格、标点/斜线", "和\\反斜线:冒号\n控制"])).toBe(
      "20261117-保留 空格、标点斜线和反斜线冒号控制",
    );
    expect(dailyDeliveryName("20261117", ["保留?*<>|", "标点"])).toBe("20261117-保留?*<>|标点");
    expect(() => dailyDeliveryName("20261117", ["/", ":"])).toThrow();
  });
  it("头尾共用留量可显式配置，片尾操作使用调用方提供的账号配置", async () => {
    expect(
      DailyTemplate.parse({ ...DEFAULT_DAILY_TEMPLATE, trim: { mode: "edges", keepMs: null } }).trim
        .outroGapMs,
    ).toBe(160);
    expect(
      DailyTemplate.parse({
        ...DEFAULT_DAILY_TEMPLATE,
        trim: { mode: "edges", keepMs: 250 },
      }).trim,
    ).toEqual({ mode: "edges", keepMs: 250, outroGapMs: 160 });
    for (const trim of [
      { mode: "edges", keepMs: -1 },
      { mode: "edges", keepMs: 1.5 },
      { mode: "edges", keepMs: null, leadMs: 100, tailMs: 250 },
    ]) {
      expect(DailyTemplate.safeParse({ ...DEFAULT_DAILY_TEMPLATE, trim }).success).toBe(false);
    }
    const root = await mkdtemp(join(tmpdir(), "mw-daily-outro-"));
    const project = await initProject(join(root, "test.mwproj"));
    const outro = {
      asset: "account-outro",
      transitionIn: { type: "fade" as const, durationMs: 300 },
      gainDb: -2,
    };
    const ops = planDailyTemplate(project, DEFAULT_DAILY_TEMPLATE, {
      titleLines: ["一", "二"],
      coverAtMs: 0,
      outro,
    });
    expect(ops.filter((op) => op.op === "outro.set")).toEqual([{ op: "outro.set", outro }]);
  });
  it("封面超宽时逐次缩小，最小字号仍超宽则报错", () => {
    const tried: number[] = [];
    expect(
      fitDailyCoverFont(DEFAULT_DAILY_TEMPLATE, (size) => {
        tried.push(size);
        return size * 9;
      }),
    ).toBe(112);
    expect(tried).toEqual([120, 116, 112]);
    expect(DEFAULT_DAILY_TEMPLATE.styles.title.font.size).toBe(64);
    expect(() => fitDailyCoverFont(DEFAULT_DAILY_TEMPLATE, () => 1041)).toThrow(/最小字号/);
  });
  it("仅在不存在时创建，已有文件包括无效文件均不覆盖", async () => {
    const root = await mkdtemp(join(tmpdir(), "mw-daily-library-"));
    expect(await ensureDailyTemplate(root)).toEqual(DEFAULT_DAILY_TEMPLATE);
    const file = join(root, "daily-template.json");
    const modified = { ...DEFAULT_DAILY_TEMPLATE, id: "custom" };
    await writeFile(file, JSON.stringify(modified));
    const before = await readFile(file, "utf8");
    expect(await ensureDailyTemplate(root)).toEqual(modified);
    expect(await readFile(file, "utf8")).toBe(before);
    await writeFile(file, "invalid");
    await expect(ensureDailyTemplate(root)).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe("invalid");
    await expect(loadDailyTemplate(root)).rejects.toThrow();
  });
  it("用 store 应用计划到空工程并通过校验", async () => {
    const root = await mkdtemp(join(tmpdir(), "mw-daily-project-"));
    const project = await initProject(join(root, "test.mwproj"));
    const ops = planDailyTemplate(project, DEFAULT_DAILY_TEMPLATE, {
      titleLines: ["第一行", "第二行"],
      coverAtMs: 0,
    });
    await applyToProject(join(root, "test.mwproj"), {
      baseRevision: 0,
      source: "cli",
      actor: "test",
      ops,
      templates: ["title-bar"],
    });
    const result = await loadProject(join(root, "test.mwproj"));
    expect(validate(result, { templates: ["title-bar"] }).ok).toBe(true);
    expect(result.styles["daily-title"]).toEqual(DEFAULT_DAILY_TEMPLATE.styles.title);
    expect(result.styles["daily-caption"]).toEqual(DEFAULT_DAILY_TEMPLATE.styles.caption);
    expect(result.styles["daily-cover"]).toEqual(DEFAULT_DAILY_TEMPLATE.styles.cover);
    expect(result.cover?.title?.props.bar).toEqual(DEFAULT_DAILY_TEMPLATE.coverBand);
    expect(() =>
      planDailyTemplate(project, DEFAULT_DAILY_TEMPLATE, {
        titleLines: ["一", "二"],
        coverAtMs: 0,
        coverFontSize: 95,
      }),
    ).toThrow();
  });
});
