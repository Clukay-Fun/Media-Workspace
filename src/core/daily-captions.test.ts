import { describe, expect, it } from "vitest";
import { normalizeCaptionPunctuation, splitDailyCaptions } from "./daily-captions";
import { planSplit } from "./edit";
import { applyOps } from "./ops";
import { type Caption, Project } from "./schema";

const caption = (text: string, times = true): Caption => ({
  id: "s1",
  asset: "a",
  text,
  startMs: 1000,
  endMs: 4000,
  highlights: [],
  ...(times ? { charStartMs: [...text].map((_, i) => 1100 + i * 80) } : {}),
});
const width = (s: string) => [...s].length * 90;
describe("今日字幕", () => {
  it("清理标点、保留顿号和英文单词空格", () => {
    expect(normalizeCaptionPunctuation("你好， 世界！A B（测试）……甲、乙～")).toBe(
      "你好世界A B测试甲、乙",
    );
  });
  it("保留非标点字符并正确处理重复词指定高亮", () => {
    expect(normalizeCaptionPunctuation("价格+10😀，收益～")).toBe("价格+10😀收益");
    const c = caption("甲乙甲乙甲乙甲乙甲乙");
    c.highlights = [{ text: "甲乙", nth: 3 }];
    const result = splitDailyCaptions({ captions: [c], measureWidth: width });
    expect(result.failures).toEqual([]);
    expect(result.captions.flatMap((item) => item.highlights).map((h) => h.text)).toEqual(["甲乙"]);
  });
  it("采用词边界自然分割并与 caption.split 时间、文字一致", () => {
    const c = caption("最好是把材料认真梳理一遍");
    const result = splitDailyCaptions({ captions: [c], measureWidth: width });
    expect(result.captions.map((v) => v.text)).toEqual(["最好是把材料", "认真梳理一遍"]);
    const p = Project.parse({
      version: 9,
      revision: 0,
      canvas: {},
      assets: { a: { kind: "video", path: "/synthetic" } },
      tracks: [
        {
          id: "main",
          kind: "video",
          main: true,
          items: [{ id: "clip", type: "clip", asset: "a", inMs: 0, outMs: 5000 }],
        },
        { id: "cap", kind: "caption", items: [c] },
      ],
    });
    const plan = planSplit(p, { id: c.id, atMs: c.charStartMs?.[6] ?? 0 });
    expect(plan.ops).toEqual([{ op: "caption.split", id: c.id, at: 6, atMs: c.charStartMs?.[6] }]);
    const actual = applyOps(p, plan.ops).project.tracks[1];
    if (!actual || actual.kind !== "caption") throw Error();
    expect(
      result.captions.map(({ text, startMs, endMs, charStartMs }) => ({
        text,
        startMs,
        endMs,
        charStartMs,
      })),
    ).toEqual(
      actual.items.map(({ text, startMs, endMs, charStartMs }) => ({
        text,
        startMs,
        endMs,
        charStartMs,
      })),
    );
  });
  it("跨断点高亮按覆盖字符裁剪到两屏", () => {
    const c = caption("甲乙丙丁戊己庚辛壬癸");
    c.highlights = [{ text: "丙丁戊己庚辛" }];
    const r = splitDailyCaptions({ captions: [c], measureWidth: width });
    expect(r.failures).toEqual([]);
    expect(r.captions.map((c) => c.highlights.map((h) => h.text))).toEqual([
      ["丙丁"],
      ["戊己庚辛"],
    ]);
  });
  it.each([10, 19, 28])("%i 字合法分屏且文字与时间守恒", (n) => {
    const c = caption(
      "这是一个关于企业财产转移业务咨询的完整中文测试句子用于检验自然断句".slice(0, n),
    );
    const r = splitDailyCaptions({ captions: [c], measureWidth: width });
    expect(r.failures).toEqual([]);
    expect(r.captions.map((x) => x.text).join("")).toBe(c.text);
    for (const v of r.captions) {
      expect([...v.text].length).toBeGreaterThanOrEqual(3);
      expect([...v.text].length).toBeLessThanOrEqual(9);
      expect(width(v.text)).toBeLessThanOrEqual(840);
      expect(v.charStartMs?.length).toBe([...v.text].length);
      expect(v.charStartMs).toEqual([...v.charStartMs!].sort((a, b) => a - b));
    }
  });
  it("顿号不作为分条点，也不在顿号两侧切开", () => {
    const c = caption("这是甲乙丙、还有丁戊己庚辛");
    const r = splitDailyCaptions({ captions: [c], measureWidth: width });
    expect(r.failures).toEqual([]);
    expect(r.captions.map((item) => item.text).join("")).toBe(c.text);
    for (const item of r.captions) {
      expect(item.text.startsWith("、")).toBe(false);
      expect(item.text.endsWith("、")).toBe(false);
    }
  });
  it("无逐字时间时按比例估计并提示", () => {
    const c = caption("最好是把材料认真梳理一遍", false);
    const r = splitDailyCaptions({ captions: [c], measureWidth: width });
    expect(r.estimated).toEqual([{ id: "s1" }]);
    expect(r.captions[0]?.endMs).toBe(2500);
    expect(r.captions[1]?.startMs).toBe(2500);
  });
  it("独立短句提示，不可拆的英文长词返回失败且保留原文", () => {
    const a = caption("好的"),
      b = { ...caption("supercalifragilistic"), id: "s2" };
    const r = splitDailyCaptions({ captions: [a, b], measureWidth: width });
    expect(r.shortCues).toEqual([{ id: "s1", text: "好的" }]);
    expect(r.failures.map((x) => x.id)).toEqual(["s2"]);
    expect(r.captions.at(-1)?.text).toBe(b.text);
  });
  it("实际度量可使九字符英文分屏", () => {
    const c = caption("ABC DEF G");
    const r = splitDailyCaptions({ captions: [c], measureWidth: (s) => [...s].length * 100 });
    expect(r.captions.map((c) => c.text).join("")).toBe(c.text);
    expect(r.captions.length).toBeGreaterThan(1);
  });
  it("标点分条后同步文字、高亮与时间", () => {
    const c = caption("你好，世界、朋友！再见大家");
    c.highlights = [{ text: "好，世界" }];
    const r = splitDailyCaptions({ captions: [c], measureWidth: width, minPiece: 2 });
    expect(r.failures).toEqual([]);
    expect(r.captions.map((x) => x.text)).toEqual(["你好", "世界、朋友", "再见大家"]);
    expect(r.captions.flatMap((x) => x.highlights.map((h) => h.text))).toEqual(["好", "世界"]);
    expect(r.captions.every((x) => x.charStartMs?.length === [...x.text].length)).toBe(true);
  });
});

it("断句避免拆开某个与句首助词", () => {
  const make = (text: string) => ({
    id: "s",
    asset: "a",
    text,
    startMs: 0,
    endMs: 5000,
    highlights: [],
  });
  for (const text of [
    "你才会拥有某个城市的户口",
    "也就自动丧失了中国国籍",
    "如果定居境外的中国公民",
  ]) {
    const r = splitDailyCaptions({
      captions: [make(text)],
      measureWidth: (s) => [...s].length * 90,
    });
    expect(r.failures).toEqual([]);
    expect(r.captions.map((c) => c.text).join("")).toBe(text);
    expect(r.captions.slice(1).some((c) => /^[的了着过吗呢吧啊嘛地得]/u.test(c.text))).toBe(false);
    expect(
      r.captions.some((c, i) => c.text.endsWith("某") && r.captions[i + 1]?.text.startsWith("个")),
    ).toBe(false);
  }
});
it("1117 两处长条保持原有边界", () => {
  for (const [text, expected] of [
    ["在我们接到的移民财产转移业务咨询中", ["在我们接到的", "移民财产转移", "业务咨询中"]],
    ["最好是把材料认真梳理一遍", ["最好是把材料", "认真梳理一遍"]],
  ] as const) {
    const cap = {
      id: "s",
      asset: "a",
      text,
      startMs: 0,
      endMs: 5000,
      highlights: [],
      charStartMs: [...text].map((_, i) => i * 200),
    };
    const r = splitDailyCaptions({ captions: [cap], measureWidth: (s) => [...s].length * 90 });
    expect(r.failures).toEqual([]);
    expect(r.captions.map((c) => c.text)).toEqual(expected);
    for (let i = 1; i < r.captions.length; i++)
      expect(r.captions[i]?.startMs).toBe(r.captions[i - 1]?.endMs);
  }
});

it("相邻字幕交错时按本条区间估算并分屏", () => {
  const first = {
    id: "s7",
    asset: "a",
    text: "地下钱庄安排不同的人收款",
    startMs: 12460,
    endMs: 13900,
    highlights: [],
    charStartMs: [
      12520, 12640, 12880, 13000, 13180, 13300, 13420, 13540, 13660, 13780, 14680, 14800,
    ],
  };
  const next = {
    id: "s8",
    asset: "a",
    text: "在境内",
    startMs: 13900,
    endMs: 14800,
    highlights: [],
    charStartMs: [13960, 14380, 14500],
  };
  const result = splitDailyCaptions({
    captions: [first, next],
    measureWidth: (text) => [...text].length * 90,
  });
  expect(result.failures).toEqual([]);
  expect(result.estimated).toEqual([{ id: "s7", reason: "逐字时间超出字幕范围" }]);
  expect(
    result.captions
      .slice(0, -1)
      .map((x) => x.text)
      .join(""),
  ).toBe(first.text);
  expect(result.captions.every((x) => [...x.text].length <= 9)).toBe(true);
});
it("逐字时间倒退时使用比例估算", () => {
  const c = {
    id: "s",
    asset: "a",
    text: "今天说几个重要的问题",
    startMs: 0,
    endMs: 2000,
    highlights: [],
    charStartMs: [0, 200, 100, 400, 500, 600, 700, 800, 900, 1000],
  };
  const result = splitDailyCaptions({
    captions: [c],
    measureWidth: (text) => [...text].length * 90,
  });
  expect(result.estimated[0]?.reason).toMatch(/倒退/);
  expect(result.failures).toEqual([]);
});
