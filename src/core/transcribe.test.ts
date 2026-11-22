import { describe, expect, it } from "vitest";
import {
  alignScript,
  chunkRegions,
  heardChars,
  normalizeScript,
  scriptLines,
  scriptLinesWithExtras,
  segmentLines,
  speechRegions,
} from "./transcribe";

const RATE = 1000;
/** 按 [开始, 结束] 毫秒造一段「有声音」的采样（1kHz，一个采样 = 1ms） */
function audio(totalMs: number, voiced: [number, number][]): Float32Array {
  const s = new Float32Array(totalMs);
  for (const [a, b] of voiced) for (let i = a; i < b; i++) s[i] = i % 2 ? 0.3 : -0.3;
  return s;
}
/** 一串字，每 180ms 一个，从 fromMs 开始 */
const say = (text: string, fromMs: number, punct: Record<number, string> = {}) =>
  [...text].map((c, i) => ({ c, startMs: fromMs + i * 180, punct: punct[i] ?? "" }));

describe("文稿逐行字幕", () => {
  it("每日模式按口播位置补入句内长词，行间独立口播保持单条", () => {
    const heard = say("不同的人在境内收款然后呢继续", 1000);
    const result = scriptLinesWithExtras("不同的人收款\n继续", "", heard, {
      keepShortExtras: true,
    });
    expect(result.lines.map((l) => l.text)).toEqual(["不同的人在境内收款", "然后呢", "继续"]);
    expect(result.lines[0]?.charStartMs).toEqual(heard.slice(0, 9).map((c) => c.startMs));
  });
  it("标题口播拆为两条并忽略短口头语", () => {
    const result = scriptLinesWithExtras(
      "我觉得\n这是重点",
      "移民财产转移\n最常见的坑",
      say("移民财产转移最常见的坑我觉得呢这是重点", 1000),
    );
    expect(result.lines.map((x) => x.text)).toEqual([
      "移民财产转移",
      "最常见的坑",
      "我觉得",
      "这是重点",
    ]);
    expect(result.ignored.map((x) => x.text)).toEqual(["呢"]);
    expect(result.extras.map((x) => x.source)).toEqual(["title", "title"]);
  });
  it("完整未读的文稿行不生成字幕", () => {
    const result = scriptLinesWithExtras(
      "今天出发\n完全遗漏的句子\n明天回来",
      "",
      say("今天出发明天回来", 1000),
    );
    expect(result.missingLines).toEqual(["完全遗漏的句子"]);
    expect(result.lines.map((x) => x.text)).toEqual(["今天出发", "明天回来"]);
  });
  it("非标题长口播独立成条并修正识音错字", () => {
    const result = scriptLinesWithExtras(
      "天气很好",
      "其他标题",
      say("另外补充说明今天天汽很好", 1000),
    );
    expect(result.extras.some((x) => x.source === "heard")).toBe(true);
    expect(result.lines.at(-1)?.text).toBe("天气很好");
  });
  it("保留非空行顺序、长句和顿号，并使用校字时间", () => {
    const script = "这是一个超过十六个字的字幕完整内容不被拆开\n\n苹果、香蕉和梨";
    const heard = say("这是一个超过十六个字的字幕完整内容不被拆开苹果香蕉和梨", 1000);
    const { spoken } = alignScript(script, heard);
    const lines = scriptLines(script, spoken);
    expect(lines.map((line) => line.text)).toEqual(script.split("\n").filter(Boolean));
    expect(lines[0]!.endMs).toBeLessThanOrEqual(lines[1]!.startMs);
    expect(lines[1]!.charStartMs).toHaveLength([...lines[1]!.text].length);
  });
});

describe("说话段落", () => {
  it("短停顿不断开，长停顿断开；加上偏移和余量", () => {
    const s = audio(3000, [
      [100, 800],
      [900, 1200],
      [1800, 2500],
    ]);
    expect(speechRegions(s, RATE, { offsetMs: 10_000, minSilenceMs: 200, padMs: 20 })).toEqual([
      { startMs: 10_080, endMs: 11_220 },
      { startMs: 11_780, endMs: 12_520 },
    ]);
    expect(speechRegions(new Float32Array(1000), RATE)).toEqual([]);
  });

  it("拼成不超过上限的小段，只在段落之间切", () => {
    const r = [
      { startMs: 0, endMs: 8000 },
      { startMs: 9000, endMs: 15_000 },
      { startMs: 16_000, endMs: 30_000 },
    ];
    expect(chunkRegions(r, 20_000)).toEqual([
      { startMs: 0, endMs: 15_000 },
      { startMs: 16_000, endMs: 30_000 },
    ]);
  });
});

describe("识音结果展开", () => {
  it("一个 token 多个字时平均分；标点挂到前一个字上", () => {
    expect(
      heardChars(
        [
          { text: "你好", startMs: 0 },
          { text: "，", startMs: 400 },
          { text: "ok", startMs: 500 },
        ],
        900,
      ),
    ).toEqual([
      { c: "你", startMs: 0, punct: "" },
      { c: "好", startMs: 200, punct: "，" },
      { c: "o", startMs: 500, punct: "" },
      { c: "k", startMs: 700, punct: "" },
    ]);
  });
});

describe("文稿校字", () => {
  it.each(["", "\uFEFF", "1\r"])("无序号或 BOM、CR 换行的 SRT 也提取正文：%j", (prefix) => {
    const input = normalizeScript(`${prefix}00:00:01,000 --> 00:00:02,000\r测试字幕\r`);
    expect(input.format).toBe("srt");
    expect(input.text).toBe("测试字幕");
  });
  it("SRT 文稿只提取 cue 正文，不把序号和时间码当字幕", () => {
    const input = normalizeScript(
      "1\r\n00:00:00,500 --> 00:00:01,500\r\n和完税材料都要核实\r\n\r\n2\r\n00:00:01,600 --> 00:00:03,000\r\n申请条件或材料没有准备好。\r\n",
    );
    expect(input.format).toBe("srt");
    expect(input.cues?.map((cue) => [cue.startMs, cue.endMs])).toEqual([
      [500, 1500],
      [1600, 3000],
    ]);
    expect(input.text).toBe("和完税材料都要核实。申请条件或材料没有准备好。");
    expect(input.text).not.toMatch(/\d{2}:\d{2}|-->\s*\d/);
  });

  it("同音错字按文稿改、时间用识音的，标点用文稿的", () => {
    const heard = say("今天天汽真号", 1000);
    const { spoken, diffs } = alignScript("今天天气真好。", heard);
    expect(spoken.map((s) => s.c).join("")).toBe("今天天气真好");
    expect(spoken.map((s) => s.startMs)).toEqual(heard.map((h) => h.startMs));
    expect(spoken.at(-1)?.punct).toBe("。");
    expect(diffs).toEqual([
      { kind: "fixed", script: "气", heard: "汽", atMs: 1540 },
      { kind: "fixed", script: "好", heard: "号", atMs: 1900 },
    ]);
  });

  it("漏读插值时间；多读、改口列出来", () => {
    const missing = alignScript("我们明天出发", say("我们出发", 0));
    expect(missing.diffs).toEqual([{ kind: "missing", script: "明天", heard: "", atMs: 360 }]);
    const t = missing.spoken.map((s) => s.startMs);
    expect(t).toEqual([0, 180, 240, 300, 360, 540]);
    const extra = alignScript("马上开始吧", say("马上马上开始吧", 0));
    expect(extra.diffs).toEqual([{ kind: "extra", script: "", heard: "马上", atMs: 0 }]);
    expect(extra.spoken.map((s) => s.c).join("")).toBe("马上开始吧");
  });
});

describe("断句", () => {
  const region = (sp: { startMs: number }[]) => [
    { startMs: (sp[0]?.startMs ?? 0) - 50, endMs: (sp.at(-1)?.startMs ?? 0) + 200 },
  ];

  it("有标点时按标点断，行尾标点不显示，顿号留着", () => {
    const sp = say("今天天气真好我们出门走走时间地点", 0, { 5: "，", 11: "。", 13: "、" });
    const lines = segmentLines(sp, region(sp));
    expect(lines.map((l) => l.text)).toEqual(["今天天气真好", "我们出门走走", "时间、地点"]);
    // 每个字（包括顿号）都有开始时间，相邻两行首尾相接
    for (const l of lines) expect(l.charStartMs).toHaveLength([...l.text].length);
    expect(lines[1]?.startMs).toBe(lines[0]?.endMs);
  });

  it("太长的句子在词边界上切，差不多长时前短后长", () => {
    const sp = say("别等客人到了门口才发现座位或餐具没有准备好", 0, { 20: "。" });
    expect(segmentLines(sp, region(sp)).map((l) => l.text)).toEqual([
      "别等客人到了门口",
      "才发现座位或餐具没有准备好",
    ]);
  });

  it("顿号连起来的并列不拆开，连词前面断", () => {
    const sp = say("出发日期集合地点和随身物品都要提前确认好", 0, { 3: "、", 19: "。" });
    expect(segmentLines(sp, region(sp)).map((l) => l.text)).toEqual([
      "出发日期、集合地点",
      "和随身物品都要提前确认好",
    ]);
  });

  it("没有标点时按停顿断；最后一行收到念完之后", () => {
    const a = say("今天天气真好", 0);
    const b = say("我们出门走走", 2000);
    const lines = segmentLines(
      [...a, ...b],
      [
        { startMs: 0, endMs: 1100 },
        { startMs: 1950, endMs: 3100 },
      ],
    );
    expect(lines.map((l) => l.text)).toEqual(["今天天气真好", "我们出门走走"]);
    expect(lines[0]).toMatchObject({ startMs: 0, endMs: 1250 });
    expect(lines[1]).toMatchObject({ startMs: 1940, endMs: 3250 });
  });
});

describe("断句：一行放不下", () => {
  it("超过 16 字时按词边界拆条，每条至少 3 字且不超过 16 字", () => {
    for (const text of [
      "不要在评论区发换汇广告请及时核实信息",
      "通过各类社交平台和贴吧发换汇推广贴引发风险",
    ]) {
      const sp = say(text, 0, { [text.length - 1]: "。" });
      const parts = segmentLines(sp, [{ startMs: 0, endMs: 10000 }], { maxChars: 16 }).map(
        (line) => line.text,
      );
      expect(parts.join("")).toBe(text);
      expect(parts.length).toBeGreaterThan(1);
      expect(parts.every((part) => [...part].length >= 3 && [...part].length <= 16)).toBe(true);
      for (const word of ["评论区", "贴吧", "换汇"]) {
        if (text.includes(word)) expect(parts.some((part) => part.includes(word))).toBe(true);
      }
    }
  });
  it("切成最少的几行，标出是切开的；一行放得下的不标", () => {
    const sp = say("别等客人到了门口才发现座位或餐具没有准备好", 0, { 20: "。" });
    const lines = segmentLines(sp, [{ startMs: 0, endMs: 4000 }], { maxChars: 10 });
    expect(lines).toHaveLength(3);
    for (const l of lines) expect([...l.text].length).toBeLessThanOrEqual(10);
    expect(lines.every((l) => l.split)).toBe(true);
    const short = segmentLines(say("我们出门走走", 0, { 5: "。" }), [{ startMs: 0, endMs: 1200 }]);
    expect(short.map((l) => l.split)).toEqual([false]);
  });

  it("保留完整语义短语，不切成单字或数字碎片", () => {
    const firstText = "和完税材料都要核实";
    const secondText = "申请条件或材料没有准备好";
    const first = say(firstText, 0, { [firstText.length - 1]: "。" });
    const second = say(secondText, 2000, { [secondText.length - 1]: "。" });
    const lines = segmentLines(
      [...first, ...second],
      [
        { startMs: 0, endMs: 1800 },
        { startMs: 1950, endMs: 4200 },
      ],
      { maxChars: 10 },
    );
    expect(lines.map((line) => line.text)).toEqual([
      "和完税材料都要核实",
      "申请条件或材料",
      "没有准备好",
    ]);
    expect(lines.every((line) => !/^\d+$/.test(line.text) && !/^.$/.test(line.text))).toBe(true);
  });
});
