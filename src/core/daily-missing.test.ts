import { expect, it } from "vitest";
import type { compile } from "./compile";
import { missingLineContext } from "./daily-missing";

it("列出缺失文案的相邻行及最终字幕时间", () => {
  const compiled = {
    fps: 30,
    captions: [
      { text: "前一", from: 30, durationInFrames: 15, hidden: false },
      { text: "句", from: 45, durationInFrames: 15, hidden: false },
      { text: "后一行", from: 90, durationInFrames: 30, hidden: false },
    ],
  } as unknown as ReturnType<typeof compile>;
  expect(missingLineContext(["前一句", "漏掉", "后一行"], ["漏掉"], compiled)).toEqual([
    {
      text: "漏掉",
      previous: { text: "前一句", startMs: 1000, endMs: 2000 },
      next: { text: "后一行", startMs: 3000, endMs: 4000 },
    },
  ]);
});
