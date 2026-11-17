import { describe, expect, it } from "vitest";
import { compile } from "./compile";
import { checkDeliveryFiles, checkJpgDimensions, checkSrt, deliveryName } from "./daily-checks";
import { computeSrtCues } from "./daily-timeline";
import { Project } from "./schema";
import { formatSrt, parseSrt } from "./srt";

it("帧量化、首帧偏移及片尾截断", () => {
  const p = Project.parse({
    version: 9,
    revision: 0,
    canvas: { fps: 30 },
    assets: {
      cover: { kind: "video", path: "cover", probe: { durationMs: 33 } },
      main: { kind: "video", path: "main", probe: { durationMs: 16667 } },
      out: { kind: "video", path: "out", probe: { durationMs: 1333 } },
    },
    tracks: [
      {
        id: "maintrack",
        kind: "video",
        main: true,
        items: [
          { id: "intro-cover", type: "clip", asset: "cover", inMs: 0, outMs: 33 },
          { id: "c1", type: "clip", asset: "main", inMs: 0, outMs: 16667 },
        ],
      },
      {
        id: "caps",
        kind: "caption",
        items: [
          { id: "first", asset: "main", startMs: 0, endMs: 1000, text: "测试字幕" },
          { id: "last", asset: "main", startMs: 16000, endMs: 16667, text: "片尾前字幕" },
        ],
      },
    ],
    outro: { asset: "out", transitionIn: { type: "fade", durationMs: 300 } },
  });
  const t = compile(p);
  expect(t.durationInFrames).toBe(532);
  expect(t.outro?.from).toBe(492);
  const cues = computeSrtCues(t);
  expect(cues[0]?.startMs).toBe(33);
  expect(cues.at(-1)?.endMs).toBe(16400);
  expect(parseSrt(formatSrt(cues))).toEqual(cues);
  expect(checkSrt(formatSrt(cues))).toBe(true);
  const hidden = structuredClone(t);
  hidden.captions[0]!.hidden = true;
  expect(computeSrtCues(hidden).map((c) => c.text)).toEqual(["片尾前字幕"]);
  const marked = structuredClone(t);
  marked.captions[0]!.text = "字幕，";
  expect(() => computeSrtCues(marked)).toThrow(/标点/);
});
describe("交付规则", () => {
  it("清理路径非法字符并验证日期", () => {
    expect(deliveryName("20261117", ["../股权? ", "/转让."])).toBe("20261117-股权 转让");
    expect(() => deliveryName("../", ["a", "b"])).toThrow();
    expect(() => deliveryName("20261117", ["/..", "***"])).toThrow();
  });
  it("要求恰好三个文件和图片尺寸", () => {
    expect(checkDeliveryFiles("a", ["a.srt", "a.jpg", "a.mp4"])).toBe(true);
    expect(checkDeliveryFiles("a", ["a.srt", "a.jpg", "a.mp4", ".DS_Store"])).toBe(false);
    expect(checkJpgDimensions(1080, 1920)).toBe(true);
  });
});
