import { msToFrame } from "../../core/time";
export function arrowStepFrames(
  fps: number,
  shift: boolean,
  direction: "ArrowLeft" | "ArrowRight",
) {
  return (shift ? 1 : Math.max(1, msToFrame(100, fps))) * (direction === "ArrowLeft" ? -1 : 1);
}
