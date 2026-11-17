import { describe, expect, it } from "vitest";
import { parseDailyBlocks, selectDailyBlock } from "./daily-script";

const block = (date: string, title = "【第一行\n第二行】", box = " ") =>
  `- [${box}] ${date}｜\n${title}\n\n正文一\n正文二`;

describe("每日文案解析", () => {
  it("支持 BOM、CRLF、CR、空行和两种复选状态", () => {
    const input =
      `\uFEFF${block("20261116")}\r\n\r\n${block("20261117", "【第一行】\n【第二行】", "x")}`
        .replace(/\n/g, "\r\n")
        .replace(/\r\r\n/g, "\r");
    const result = parseDailyBlocks(input);
    expect(result).toEqual([
      {
        date: "20261116",
        titleLines: ["第一行", "第二行"],
        bodyLines: ["正文一", "正文二"],
        checked: false,
      },
      {
        date: "20261117",
        titleLines: ["第一行", "第二行"],
        bodyLines: ["正文一", "正文二"],
        checked: true,
      },
    ]);
    expect(selectDailyBlock(result, "20261117")).toEqual(result[1]);
    expect(() => selectDailyBlock(result, "20261201")).toThrow(/20261201.*第 0 行.*不存在/);
  });
  it.each([
    [block("20261116") + "\n" + block("20261116"), /20261116.*第 7 行.*重复/],
    ["- [ ] 20261117｜\n正文", /20261117.*第 2 行.*标题缺失/],
    ["- [ ] 20261117｜\n【第一行\n第二行", /20261117.*第 2 行.*没有闭合/],
    [block("20261117", "【只有一行】"), /20261117.*第 2 行.*恰好两行/],
    [block("20261117", "【第一行\n第二行\n第三行】"), /20261117.*第 2 行.*恰好两行/],
  ])("拒绝错误文案 %#", (input, expected) => {
    expect(() => parseDailyBlocks(input)).toThrow(expected);
  });
});
