import { frameToMs, msToFrame } from "./time";

export function coverCandidateTimes({
  speechEndMs,
  durationMs,
  fps = 30,
}: {
  speechEndMs: number;
  durationMs: number;
  fps?: number;
}) {
  if (
    !Number.isFinite(durationMs) ||
    durationMs <= 0 ||
    !Number.isInteger(fps) ||
    fps <= 0 ||
    !Number.isFinite(speechEndMs)
  )
    throw new Error("候选时间参数无效");
  const lastFrame = Math.max(0, Math.ceil((durationMs * fps) / 1000) - 1);
  // 留两帧用于动作量前后比较；短视频仍返回可用的中心帧。
  const lo = Math.min(2, lastFrame),
    hi = Math.max(lo, lastFrame - 2);
  const centerMs = speechEndMs + 300;
  const frames = [
    ...new Set(
      [-200, -100, 0, 100, 200].map((offset) =>
        Math.max(lo, Math.min(hi, msToFrame(centerMs + offset, fps))),
      ),
    ),
  ];
  return {
    centerMs,
    candidates: frames.map((frame) => ({ frame, atMs: frameToMs(frame, fps) })),
    reason: frames.length < 5 ? "视频边界导致候选帧重复" : null,
  };
}

export function fitCoverFont(
  lines: readonly [string, string],
  measureWidth: (line: string, size: number) => number,
  opts: { start?: number; step?: number; min?: number; maxWidth?: number } = {},
) {
  const { start = 120, step = 4, min = 96, maxWidth = 1040 } = opts;
  if (step <= 0 || min > start || maxWidth <= 0) throw new Error("封面字号参数无效");
  for (let size = start; size >= min; size -= step) {
    const widths = lines.map((line) => measureWidth(line, size));
    if (widths.some((v) => !Number.isFinite(v) || v < 0)) throw new Error("封面宽度度量无效");
    if (widths.every((v) => v <= maxWidth)) return { ok: true as const, size, widths };
    if (size - step < min)
      return {
        ok: false as const,
        size,
        failures: widths.flatMap((width, i) => (width > maxWidth ? [{ line: i + 1, width }] : [])),
      };
  }
  throw new Error("无有效封面字号");
}

export type GrayCandidate = {
  frame: number;
  pixels: Uint8Array;
  before: Uint8Array;
  after: Uint8Array;
  width: number;
  height: number;
};
export function scoreCoverCandidates(candidates: readonly GrayCandidate[]) {
  const scores = candidates.map(({ frame, pixels, before, after, width, height }) => {
    if (
      width < 3 ||
      height < 3 ||
      pixels.length !== width * height ||
      before.length !== pixels.length ||
      after.length !== pixels.length
    )
      throw new Error("候选灰度数据不合法");
    let sum = 0,
      squares = 0,
      n = 0,
      motion = 0;
    for (let y = 1; y < height - 1; y++)
      for (let x = 1; x < width - 1; x++) {
        const i = y * width + x;
        const v =
          4 * (pixels[i] ?? 0) -
          (pixels[i - 1] ?? 0) -
          (pixels[i + 1] ?? 0) -
          (pixels[i - width] ?? 0) -
          (pixels[i + width] ?? 0);
        sum += v;
        squares += v * v;
        n++;
      }
    for (let i = 0; i < pixels.length; i++)
      motion +=
        (Math.abs((pixels[i] ?? 0) - (before[i] ?? 0)) +
          Math.abs((pixels[i] ?? 0) - (after[i] ?? 0))) /
        2;
    return {
      frame,
      sharpness: squares / n - (sum / n) ** 2,
      motion: motion / pixels.length,
      blur: false,
    };
  });
  const sorted = scores.map((s) => s.sharpness).toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2
      ? (sorted[middle] ?? 0)
      : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
  for (const score of scores) score.blur = score.sharpness < median * 0.6;
  const recommended =
    scores
      .filter((s) => !s.blur)
      .toSorted((a, b) => a.motion - b.motion || b.sharpness - a.sharpness)[0]?.frame ?? null;
  return { scores, median, recommended };
}
