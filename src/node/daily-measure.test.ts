import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { splitDailyCaptions } from "../core/daily-captions";
import type { Caption } from "../core/schema";
import { dailyMeasureCandidates, measureDailyWidths } from "./daily-measure";

const fontPath =
  process.env.MW_DAILY_TEST_FONT ??
  "/Users/clukay/Program/Media Workspace/media-workspace/assets/fonts/alibaba-puhuiti-3/AlibabaPuHuiTi-3-75-SemiBold.woff2";
const chromiumPath =
  process.env.MW_DAILY_TEST_CHROMIUM ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const available = existsSync(fontPath) && existsSync(chromiumPath);
describe("Chromium 实际字体度量", () => {
  it("产生候选片段", () =>
    expect(dailyMeasureCandidates(["甲乙丙"], 2)).toEqual(["甲", "甲乙", "乙", "乙丙", "丙"]));
  it.skipIf(!available)(
    "10、19、28 字以及英文数字都按真实字宽分屏",
    async () => {
      const source = "这是一个关于企业财产转移业务咨询的完整中文测试句子用于检验自然断句";
      const texts = [10, 19, 28]
        .map((n) => source.slice(0, n))
        .concat(["企业2026年分红", "企业ABC分红规则"]);
      const measured = await measureDailyWidths(dailyMeasureCandidates(texts), {
        fontPath,
        chromiumPath,
      });
      for (const text of texts) {
        const cap: Caption = {
          id: "test",
          asset: "a",
          text,
          startMs: 0,
          endMs: 5000,
          highlights: [],
        };
        const result = splitDailyCaptions({
          captions: [cap],
          measureWidth: (s) => measured.get(s) ?? NaN,
        });
        expect(result.failures).toEqual([]);
        expect(result.captions.map((c) => c.text).join("")).toBe(text);
        for (const c of result.captions) {
          expect([...c.text].length).toBeGreaterThanOrEqual(3);
          expect([...c.text].length).toBeLessThanOrEqual(9);
          expect(measured.get(c.text)).toBeLessThanOrEqual(840);
        }
      }
    },
    30000,
  );
  it.skipIf(!available)(
    "加载普惠体 600 并度量中文、英文和数字",
    async () => {
      const widths = await measureDailyWidths(
        ["有不少涉及企业分红", "企业2026年分红", "企业ABC分红规则"],
        { fontPath, chromiumPath },
      );
      expect(widths.get("有不少涉及企业分红")).toBeCloseTo(832.46, 1);
      expect(widths.get("企业2026年分红")).toBeCloseTo(682.44, 1);
      expect(widths.get("企业ABC分红规则")).toBeLessThan(840);
    },
    30000,
  );
});
