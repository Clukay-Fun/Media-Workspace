import { expect, it } from "vitest";
import { coverCandidateTimes, fitCoverFont, scoreCoverCandidates } from "./daily-cover";

it("候选帧对齐去重，短片报告不足", () => {
  const x = coverCandidateTimes({ speechEndMs: 18040, durationMs: 20074 });
  expect(x.centerMs).toBe(18340);
  expect(x.candidates.map((c) => c.frame)).toEqual([544, 547, 550, 553, 556]);
  expect(coverCandidateTimes({ speechEndMs: 0, durationMs: 100 }).candidates.length).toBeLessThan(
    5,
  );
  expect(coverCandidateTimes({ speechEndMs: 990, durationMs: 1000 }).reason).toBeTruthy();
});
it("字号适配不低于 96", () => {
  const m = (s: string, n: number) => s.length * n;
  expect(fitCoverFont(["股权转让或分红的钱", "可以汇出吗"], m).size).toBe(112);
  expect(fitCoverFont(["移民财产转移", "测试"], m).size).toBe(120);
  expect(fitCoverFont(["非常非常非常非常非常非常长的标题", "测试"], m).ok).toBe(false);
});
it("优先清晰低动作", () => {
  const pixels = new Uint8Array([0, 0, 0, 0, 255, 0, 0, 0, 0]);
  const flat = new Uint8Array(9);
  const r = scoreCoverCandidates([
    { frame: 1, pixels, before: pixels, after: pixels, width: 3, height: 3 },
    { frame: 2, pixels: flat, before: pixels, after: pixels, width: 3, height: 3 },
  ]);
  expect(r.recommended).toBe(1);
});
