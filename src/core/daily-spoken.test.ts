import { describe, expect, it } from "vitest";
import { splitDailyCaptions } from "./daily-captions";
import { insertShortSpoken } from "./daily-spoken";
import type { Caption } from "./schema";
import { scriptLinesWithExtras } from "./transcribe";

const cap = (id: string, text: string, startMs: number): Caption => ({
  id,
  asset: "a",
  text,
  startMs,
  endMs: startMs + text.length * 100 + 50,
  charStartMs: [...text].map((_, i) => startMs + i * 100),
  highlights: [],
});
const add = (text: string, atMs: number) => ({
  text,
  atMs,
  charStartMs: [...text].map((_, i) => atMs + i * 20),
});
describe("每日口播补入", () => {
  it("将短词插入字幕中间并保持逐字时间", () => {
    const x = insertShortSpoken([cap("s1", "你才会拥有某个城市的户口", 1000)], [add("中国", 1450)]);
    expect(x.captions[0]?.text).toBe("你才会拥有中国某个城市的户口");
    const c = x.captions[0]!;
    expect(c.charStartMs).toHaveLength([...c.text].length);
    expect(c.charStartMs).toEqual(c.charStartMs?.toSorted((a, b) => a - b));
    const split = splitDailyCaptions({
      captions: x.captions,
      measureWidth: (t) => [...t].length * 80,
    });
    expect(split.failures).toEqual([]);
    expect(split.captions.every((c) => [...c.text].length <= 9)).toBe(true);
  });
  it("字幕之前补入那及那你", () => {
    const x = insertShortSpoken(
      [cap("s1", "前面说话", 1000), cap("s2", "有户口", 3000), cap("s3", "理论上户口", 5000)],
      [add("那", 2900), add("那你", 4900)],
    );
    expect(x.captions.map((c) => c.text)).toEqual(["前面说话", "那有户口", "那你理论上户口"]);
  });
  it("同距离优先后一条", () => {
    const x = insertShortSpoken(
      [cap("s1", "前文", 1000), cap("s2", "后文", 1400)],
      [add("你", 1325)],
    );
    expect(x.captions[1]?.text).toBe("你后文");
  });
  it("纯语气词只丢弃并报告，旧行为不变", () => {
    const heard = [..."今天呢出发"].map((c, i) => ({ c, startMs: 1000 + i * 100, punct: "" }));
    expect(scriptLinesWithExtras("今天出发", "", heard).ignored.map((x) => x.text)).toEqual(["呢"]);
    const x = scriptLinesWithExtras("今天出发", "", heard, { keepShortExtras: true });
    expect(x.droppedFillers.map((x) => x.text)).toEqual(["呢"]);
    expect(x.spokenAdditions).toEqual([]);
  });
  it("保留插入位置两侧的高亮", () => {
    const c = cap("s1", "今天出发", 1000);
    c.highlights = [{ text: "今天出发" }];
    const x = insertShortSpoken([c], [add("你", 1150)]).captions[0]!;
    expect(x.text).toBe("今天你出发");
    expect(x.highlights.map((h) => h.text)).toEqual(["今天", "出发"]);
  });
  it("缺少逐字时间时插值并标记估算", () => {
    const x = insertShortSpoken(
      [cap("s1", "今天出发", 1000)],
      [{ text: "中国", atMs: 1150, charStartMs: [] }],
    );
    expect(x.applied[0]?.estimated).toBe(true);
    const c = x.captions[0]!;
    expect(c.charStartMs).toHaveLength([...c.text].length);
    expect(c.charStartMs).toEqual(c.charStartMs?.toSorted((a, b) => a - b));
  });
  it("衔接词在 800ms 内优先并入后一条", () => {
    const x = insertShortSpoken(
      [cap("s1", "前文", 1000), cap("s2", "后文", 2000)],
      [add("那你", 1400)],
    );
    expect(x.captions[1]?.text).toBe("那你后文");
  });
});
it("衔接词即使靠近前句也优先并入 800ms 内的后句", () => {
  const p = cap("p", "中国国籍", 1000),
    next = cap("n", "理论上户口", 2200);
  const r = insertShortSpoken([p, next], [add("那你", 1600)]);
  expect(r.captions[0]?.text).toBe("中国国籍");
  expect(r.captions[1]?.text).toBe("那你理论上户口");
});
it("后句超过 800ms 时保留原就近行为", () => {
  const r = insertShortSpoken(
    [cap("p", "中国国籍", 1000), cap("n", "理论上户口", 3000)],
    [add("那你", 1600)],
  );
  expect(r.captions[0]?.text).toBe("中国国籍那你");
});

it("报告记录插入后实际使用的逐字时间", () => {
  const result = insertShortSpoken(
    [cap("p", "前文", 1000), cap("n", "后文", 2000)],
    [{ text: "那", atMs: 1400, charStartMs: [1000] }],
  );
  expect(result.applied[0]?.charStartMs).toEqual([1250]);
  expect(result.applied[0]?.estimated).toBe(true);
});
