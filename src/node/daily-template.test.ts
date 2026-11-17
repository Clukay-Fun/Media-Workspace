import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_DAILY_TEMPLATE,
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
        size: 96,
        letterSpacing: 0,
        lineHeight: 1.22,
      },
      fill: "#F9E115",
      stroke: { color: "#000000", width: 4 },
      shadow: { color: "#00000080", blur: 10, x: 4, y: 4 },
      layout: { ...layout, x: 540, y: 254, maxWidth: 960 },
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
    expect(DEFAULT_DAILY_TEMPLATE.styles.title.font.size).toBe(96);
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
