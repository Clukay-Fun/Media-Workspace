import type { compile } from "./compile";
import { normalizeCaptionPunctuation } from "./daily-captions";
import { frameToMs } from "./time";

export function missingLineContext(
  lines: readonly string[],
  missing: readonly string[],
  compiled: ReturnType<typeof compile>,
) {
  const cues = compiled.captions.filter((c) => !c.hidden).toSorted((a, b) => a.from - b.from);
  const text = cues.map((c) => normalizeCaptionPunctuation(c.text)).join("");
  const bounds = cues.map((c, i) => {
    const start = cues
      .slice(0, i)
      .reduce((n, x) => n + normalizeCaptionPunctuation(x.text).length, 0);
    return { start, end: start + normalizeCaptionPunctuation(c.text).length, cue: c };
  });
  const neighbor = (line: string | undefined) => {
    if (line === undefined) return null;
    const normalized = normalizeCaptionPunctuation(line);
    const at = normalized ? text.indexOf(normalized) : -1;
    if (at < 0 || text.indexOf(normalized, at + 1) !== -1)
      return { text: line, startMs: null, endMs: null };
    const found = bounds.filter((b) => b.start < at + normalized.length && b.end > at);
    const first = found[0]?.cue,
      last = found.at(-1)?.cue;
    return {
      text: line,
      startMs: first ? Math.round(frameToMs(first.from, compiled.fps)) : null,
      endMs: last ? Math.round(frameToMs(last.from + last.durationInFrames, compiled.fps)) : null,
    };
  };
  return missing.map((line) => {
    const i = lines.indexOf(line);
    const unique = i >= 0 && lines.lastIndexOf(line) === i;
    return {
      text: line,
      previous: neighbor(unique ? lines[i - 1] : undefined),
      next: neighbor(unique ? lines[i + 1] : undefined),
    };
  });
}
