import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parseDailyBlocks, selectDailyBlock } from "../core/daily-script";

const localFile = [
  "/Users/clukay/Desktop/原片/文案.txt",
  "/Users/clukay/Desktop/原片/原始文案.txt",
].find(existsSync);
it.skipIf(!localFile)("只读回归真实文案，所有日期解析成功", () => {
  const file = localFile as string;
  const bytes = readFileSync(file);
  const hash = (v: Buffer) => createHash("sha256").update(v).digest("hex");
  const blocks = parseDailyBlocks(bytes.toString("utf8"));
  expect(blocks.length).toBeGreaterThan(0);
  for (const block of blocks) {
    expect(selectDailyBlock(blocks, block.date)).toEqual(block);
    expect(block.titleLines.every(Boolean)).toBe(true);
  }
  if (blocks.some((block) => block.date === "20261117"))
    expect(selectDailyBlock(blocks, "20261117")).toEqual({
      date: "20261117",
      checked: false,
      titleLines: ["股权转让或分红的钱", "可以汇出吗"],
      bodyLines: [
        "在我们接到的移民财产转移业务咨询中",
        "有不少涉及企业分红",
        "或者股权转让",
        "按规定是可以",
        "但是实际上比较复杂",
        "最好是把材料认真梳理一遍",
        "做个评估",
      ],
    });
  expect(hash(readFileSync(file))).toBe(hash(bytes));
});
