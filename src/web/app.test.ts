import { expect, it } from "vitest";
import { arrowStepFrames } from "./lib/keyboard";

it("方向键 0.1 秒，Shift 一帧", () => {
  expect(arrowStepFrames(30, false, "ArrowRight")).toBe(3);
  expect(arrowStepFrames(30, false, "ArrowLeft")).toBe(-3);
  expect(arrowStepFrames(30, true, "ArrowRight")).toBe(1);
  expect(arrowStepFrames(30, true, "ArrowLeft")).toBe(-1);
});
