import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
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
