import type { Caption } from "./schema";

export type ShortSpoken = { text: string; atMs: number; charStartMs: number[] };
export type AppliedSpoken = ShortSpoken & { targetId: string; estimated: boolean };

/** 合并口播短词，按已有逐字时间寻找位置，不创建短字幕。 */
export function insertShortSpoken(captions: readonly Caption[], additions: readonly ShortSpoken[]) {
  const result = captions.map((c) => ({
    ...c,
    charStartMs: c.charStartMs?.slice(),
    highlights: c.highlights.map((h) => ({ ...h })),
  }));
  const applied: AppliedSpoken[] = [];
  for (const addition of additions.toSorted((a, b) => a.atMs - b.atMs)) {
    const targetTime = addition.atMs;
    const inside = result.findIndex((c) => c.startMs <= targetTime && targetTime < c.endMs);
    const before = result.findLastIndex((c) => c.endMs <= targetTime);
    const after = result.findIndex((c) => c.startMs > targetTime);
    let index = inside;
    const next = result.findIndex((c) => c.startMs > targetTime);
    if (
      /^(那|那你|那么|然后|所以)$/u.test(addition.text) &&
      next >= 0 &&
      result[next]!.startMs - targetTime <= 800
    )
      index = next;
    if (index < 0) {
      if (before < 0) index = after;
      else if (after < 0) index = before;
      else
        index =
          targetTime - result[before]!.endMs < result[after]!.startMs - targetTime ? before : after;
    }
    if (index < 0) continue;
    const cap = result[index]!;
    if (index === next && inside >= 0 && inside !== index && result[inside]!.endMs > targetTime) {
      const prev = result[inside]!;
      const last = prev.charStartMs?.at(-1) ?? prev.startMs;
      if (last < targetTime) prev.endMs = targetTime;
    }
    const oldChars = [...cap.text];
    const oldTimes =
      cap.charStartMs ??
      oldChars.map((_, i) =>
        Math.round(cap.startMs + ((cap.endMs - cap.startMs) * i) / oldChars.length),
      );
    const at = oldTimes.findIndex((t) => t > targetTime);
    const position = at < 0 ? oldChars.length : at;
    const incoming = [...addition.text];
    const lower = position ? oldTimes[position - 1]! : (result[index - 1]?.endMs ?? 0);
    const upper =
      position < oldTimes.length
        ? oldTimes[position]!
        : (result[index + 1]?.startMs ?? Math.max(cap.endMs, targetTime + 300));
    let estimated =
      !cap.charStartMs ||
      addition.charStartMs.length !== incoming.length ||
      addition.charStartMs.some((t) => !Number.isFinite(t));
    let times = incoming.map((_, i) => {
      const raw = addition.charStartMs[i];
      if (!Number.isFinite(raw)) {
        estimated = true;
        return Math.round(lower + ((upper - lower) * (i + 1)) / (incoming.length + 1));
      }
      const clamped = Math.max(lower, Math.min(upper, raw!));
      if (clamped !== raw) estimated = true;
      return clamped;
    });
    let floor = lower;
    times = times.map((t) => {
      floor = Math.max(floor, t);
      return floor;
    });
    const flags = oldChars.map(() => false);
    for (const h of cap.highlights) {
      const term = [...h.text];
      let occurrence = 0;
      for (let i = 0; term.length && i <= oldChars.length - term.length; i++) {
        if (oldChars.slice(i, i + term.length).join("") !== h.text) continue;
        if (h.nth === undefined || h.nth === occurrence)
          for (let k = i; k < i + term.length; k++) flags[k] = true;
        occurrence++;
      }
    }
    const chars = [...oldChars.slice(0, position), ...incoming, ...oldChars.slice(position)];
    const marked = [
      ...flags.slice(0, position),
      ...incoming.map(() => false),
      ...flags.slice(position),
    ];
    const highlights: Caption["highlights"] = [];
    for (let i = 0; i < chars.length; ) {
      if (!marked[i]) {
        i++;
        continue;
      }
      let end = i + 1;
      while (marked[end]) end++;
      const text = chars.slice(i, end).join("");
      let nth = 0;
      for (let k = 0; k < i; k++) if (chars.slice(k, k + end - i).join("") === text) nth++;
      highlights.push({ text, nth });
      i = end;
    }
    cap.text = chars.join("");
    cap.charStartMs = [...oldTimes.slice(0, position), ...times, ...oldTimes.slice(position)];
    cap.startMs = Math.min(cap.startMs, times[0] ?? cap.startMs);
    cap.endMs = Math.max(cap.endMs, (times.at(-1) ?? cap.endMs - 1) + 1);
    cap.highlights = highlights;
    applied.push({ ...addition, charStartMs: times, targetId: cap.id, estimated });
  }
  return { captions: result, applied };
}
