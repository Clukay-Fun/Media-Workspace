import type { Caption, Highlight } from "./schema";
import { captionBreakScores } from "./transcribe";

const BREAK = /^[，。？！；：,.?!;:]$/u;
const PUNCT = /^[\p{P}~～]$/u;
const CJK = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u;

type Normalized = { text: string; indices: number[]; breaks: number[] };
function normalize(text: string): Normalized {
  const source = [...text];
  const chars: string[] = [];
  const indices: number[] = [];
  const breaks: number[] = [];
  for (let i = 0; i < source.length; i++) {
    const c = source[i] ?? "";
    if (BREAK.test(c)) {
      if (chars.length && breaks.at(-1) !== chars.length) breaks.push(chars.length);
      continue;
    }
    if (c !== "、" && PUNCT.test(c)) continue;
    if (/\s/u.test(c)) {
      const before = chars.at(-1) ?? "";
      let j = i + 1;
      while (j < source.length && /\s/u.test(source[j] ?? "")) j++;
      const after = source[j] ?? "";
      if (
        !before ||
        !after ||
        CJK.test(before) ||
        CJK.test(after) ||
        before === " " ||
        BREAK.test(after)
      )
        continue;
      chars.push(" ");
      indices.push(i);
      continue;
    }
    chars.push(c);
    indices.push(i);
  }
  while (chars.at(-1) === " ") {
    chars.pop();
    indices.pop();
  }
  return { text: chars.join(""), indices, breaks: breaks.filter((n) => n < chars.length) };
}
export function normalizeCaptionPunctuation(text: string): string {
  return normalize(text).text;
}

type Span = { start: number; end: number };
function highlightSpans(cap: Caption): Span[] {
  const chars = [...cap.text];
  return cap.highlights.flatMap((h) => {
    const term = [...h.text];
    const found: Span[] = [];
    if (!term.length) return found;
    for (let i = 0; i <= chars.length - term.length; i++)
      if (chars.slice(i, i + term.length).join("") === h.text)
        found.push({ start: i, end: i + term.length });
    return h.nth === undefined ? found : found[h.nth] ? [found[h.nth] as Span] : [];
  });
}
function highlightsFor(chars: string[], originalIndices: number[], spans: Span[]): Highlight[] {
  const covered = originalIndices.map((index) =>
    spans.some((s) => s.start <= index && index < s.end),
  );
  const highlights: Highlight[] = [];
  for (let i = 0; i < chars.length; ) {
    if (!covered[i]) {
      i++;
      continue;
    }
    let end = i + 1;
    while (end < chars.length && covered[end]) end++;
    const text = chars.slice(i, end).join("");
    let nth = 0;
    for (let j = 0; j < i; j++) if (chars.slice(j, j + end - i).join("") === text) nth++;
    highlights.push({ text, nth });
    i = end;
  }
  return highlights;
}

export type DailyCaptionResult = {
  captions: Caption[];
  splits: { id: string; cuts: number[] }[];
  shortCues: { id: string; text: string }[];
  estimated: { id: string; reason?: string }[];
  failures: { id: string; reason: string }[];
};
export function splitDailyCaptions({
  captions,
  measureWidth,
  maxChars = 9,
  minPiece = 3,
  boxWidth = 840,
  inlineTimes = [],
}: {
  captions: readonly Caption[];
  measureWidth: (text: string) => number;
  maxChars?: number;
  minPiece?: number;
  boxWidth?: number;
  inlineTimes?: readonly number[];
}): DailyCaptionResult {
  if (
    !Number.isInteger(maxChars) ||
    !Number.isInteger(minPiece) ||
    minPiece < 1 ||
    maxChars < minPiece ||
    !Number.isFinite(boxWidth) ||
    boxWidth <= 0
  )
    throw new Error("字幕分屏参数无效");
  const result: DailyCaptionResult = {
    captions: [],
    splits: [],
    shortCues: [],
    estimated: [],
    failures: [],
  };
  const used = new Set(captions.map((c) => c.id));
  for (const [capIndex, original] of captions.entries()) {
    const preferFewer = inlineTimes.some((t) => original.charStartMs?.includes(t));
    const raw = original.charStartMs;
    const prev = captions[capIndex - 1],
      next = captions[capIndex + 1];
    let estimateReason: string | undefined;
    if (
      raw &&
      (raw.length !== [...original.text].length ||
        raw.some((t, i) => !Number.isFinite(t) || (i > 0 && t < raw[i - 1]!)))
    )
      estimateReason = "逐字时间长度无效或出现倒退";
    else if (raw?.some((t) => t < original.startMs || t >= original.endMs))
      estimateReason = "逐字时间超出字幕范围";
    else if (
      raw?.some(
        (t) =>
          (prev && prev.startMs <= t && t < prev.endMs) ||
          (next && next.startMs <= t && t < next.endMs),
      )
    )
      estimateReason = "逐字时间与相邻字幕交错";
    const cap = estimateReason ? { ...original, charStartMs: undefined } : original;
    const norm = normalize(cap.text),
      chars = [...norm.text],
      spans = highlightSpans(cap);
    const times = cap.charStartMs
      ? norm.indices.map((i) => cap.charStartMs?.[i] ?? cap.startMs)
      : chars.map((_, i) =>
          Math.round(cap.startMs + ((cap.endMs - cap.startMs) * i) / chars.length),
        );
    const boundaries = [0, ...norm.breaks, chars.length];
    const cuts: number[] = [];
    let reason = "";
    if (!chars.length) reason = "清理后无字幕文字";
    if (cap.endMs <= cap.startMs) reason = "字幕时间范围无效";
    if (
      cap.charStartMs &&
      (cap.charStartMs.length !== [...cap.text].length ||
        times.some(
          (t, i) => t < cap.startMs || t >= cap.endMs || (i > 0 && t < (times[i - 1] ?? t)),
        ))
    )
      reason = "逐字时间无效";
    const forbidPair = (k: number) =>
      chars[k] === "个" && /[某哪这那每几一]/u.test(chars[k - 1] ?? "");
    for (let clause = 0; clause < boundaries.length - 1 && !reason; clause++) {
      const a = boundaries[clause] ?? 0,
        b = boundaries[clause + 1] ?? 0,
        length = b - a;
      const shortOriginal = boundaries.length === 2 && length < minPiece;
      if (length < minPiece && !shortOriginal) {
        reason = "标点分条后少于最小字符数";
        break;
      }
      const text = chars.slice(a, b).join("");
      const wholeWidth = length <= maxChars ? measureWidth(text) : Number.POSITIVE_INFINITY;
      if (
        length <= maxChars &&
        Number.isFinite(wholeWidth) &&
        wholeWidth >= 0 &&
        wholeWidth <= boxWidth
      ) {
        cuts.push(b);
        continue;
      }
      const intervals = times
        .slice(a + 1, b)
        .map((t, i) => t - (times[a + i] ?? t))
        .toSorted((x, y) => x - y);
      const typicalGap = intervals[Math.floor(intervals.length / 2)] ?? 0;
      const scores = captionBreakScores(text, (k) =>
        Math.max(0, (times[a + k + 1] ?? 0) - (times[a + k] ?? 0) - typicalGap),
      );
      const cost = new Map(scores.map((x) => [a + x.at, x.cost]));
      const allowed = new Set([
        a,
        b,
        ...[...cost.keys()].filter(
          (k) => chars[k - 1] !== "、" && chars[k] !== "、" && !forbidPair(k),
        ),
      ]);
      const best = new Map<number, { score: number; path: number[] }>([
        [a, { score: 0, path: [] }],
      ]);
      for (let end = a + 1; end <= b; end++) {
        if (!allowed.has(end)) continue;
        for (let start = Math.max(a, end - maxChars); start < end; start++) {
          const prev = best.get(start);
          if (!prev) continue;
          const n = end - start;
          if (n < minPiece && !shortOriginal) continue;
          const piece = chars.slice(start, end).join("");
          const width = measureWidth(piece);
          if (!Number.isFinite(width) || width < 0 || width > boxWidth) continue;
          if (
            end < chars.length &&
            ((times[end] ?? cap.endMs) <= (times[start] ?? cap.startMs) ||
              (times[end] ?? cap.endMs) >= cap.endMs)
          )
            continue;
          const score =
            prev.score +
            0.3 +
            Math.max(0, n - 6) ** 2 * 0.15 +
            (end < b
              ? (cost.get(end) ?? 0) +
                (/^[的了着过吗呢吧啊嘛地得]$/u.test(chars[end] ?? "") ? 2 : 0)
              : 0);
          const current = best.get(end);
          const count = prev.path.length + 1;
          if (
            !current ||
            (preferFewer && count < current.path.length) ||
            ((!preferFewer || count === current.path.length) && score < current.score)
          )
            best.set(end, { score, path: [...prev.path, end] });
        }
      }
      const found = best.get(b);
      if (!found) {
        reason = `无法按词边界拆成 ${minPiece}–${maxChars} 字且宽度不超过 ${boxWidth}px`;
        break;
      }
      cuts.push(...found.path);
    }
    let previousTime = cap.startMs;
    for (const cut of cuts.slice(0, -1)) {
      const at = times[cut] ?? cap.endMs;
      if (at <= previousTime || at >= cap.endMs) reason = "分屏时间重叠或不足";
      previousTime = at;
    }
    if (reason) {
      result.failures.push({ id: cap.id, reason });
      result.captions.push(cap);
      continue;
    }
    if (chars.length < minPiece) result.shortCues.push({ id: cap.id, text: norm.text });
    const needsSplit = cuts.length > 1;
    if (estimateReason) result.estimated.push({ id: cap.id, reason: estimateReason });
    else if (needsSplit && !cap.charStartMs) result.estimated.push({ id: cap.id });
    if (needsSplit) result.splits.push({ id: cap.id, cuts: cuts.slice(0, -1) });
    let from = 0;
    for (const [index, to] of cuts.entries()) {
      let id = cap.id;
      if (index) {
        let n = index;
        do {
          const suffix = `-daily-${n++}`;
          id = `${cap.id.slice(0, 64 - suffix.length)}${suffix}`;
        } while (used.has(id));
        used.add(id);
      }
      const slice = chars.slice(from, to);
      const item: Caption = {
        ...cap,
        id,
        text: slice.join(""),
        startMs: from ? (times[from] ?? cap.startMs) : cap.startMs,
        endMs: to < chars.length ? (times[to] ?? cap.endMs) : cap.endMs,
        highlights: highlightsFor(slice, norm.indices.slice(from, to), spans),
      };
      if (cap.charStartMs || needsSplit || estimateReason) item.charStartMs = times.slice(from, to);
      result.captions.push(item);
      from = to;
    }
  }
  return result;
}
