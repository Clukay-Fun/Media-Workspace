import type { AsrToken } from "./align";
import { MwError } from "./errors";
import { parseSrt, type SrtCue } from "./srt";

// 从原片识音出字幕（阶段 F，docs/decisions/0025）：
// 1. 按响度找出说话的段落（speechRegions），长音频按停顿切成小段送去识音；
// 2. 有文稿时把识别出的字和文稿对齐（alignScript）：字以文稿为准，时间用识音的，对不上的地方列出来；
// 3. 按标点、停顿和词边界断成一行一句的字幕（segmentLines）。
// 这里全是纯函数，识音本身在 node/asr。

export type Region = { startMs: number; endMs: number };

/** 文稿来源：CLI/API 允许直接传纯文本或 SRT；SRT 的序号和时间轴不能进入校字文本。 */
export type ScriptInput = { text: string; format: "text" | "srt"; cues?: SrtCue[] };

/**
 * 识别脚本文稿格式并提取正文。
 * SRT cue 之间用句号隔开，保留 cue 内的标点和换行语义；时间信息随 cues 返回，
 * 供调用方需要时按原片时间进一步处理。看起来不像 SRT 的内容按纯文本兼容。
 */
export function normalizeScript(script: string): ScriptInput {
  const looksLikeSrt = /(?:^|[\r\n])\s*\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->/.test(script);
  if (!looksLikeSrt) return { text: script, format: "text" };
  const cues = parseSrt(script);
  const text = cues
    .map((cue) => cue.text.replace(/\s*\r?\n\s*/g, "。"))
    .filter((cue) => cue.trim().length > 0)
    .join("。")
    .replace(/。{2,}/g, "。");
  return { text, format: "srt", cues };
}

/** 一个发音的字：c 是显示的字，startMs 是开始念的源时间；punct 是紧跟在后面的标点（来自文稿或识音） */
export type Spoken = { c: string; startMs: number; punct: string };

/** 按文稿行保留完整文本，发音时间仍由全篇校字结果提供。 */
export function scriptLines(script: string, spoken: Spoken[]): Line[] {
  const texts = script
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  let cursor = 0;
  let previousEnd = 0;
  return texts.map((text) => {
    const count = [...text].filter((c) => !SILENT.test(c)).length;
    const chars = spoken.slice(cursor, cursor + count);
    if (!count || chars.length !== count) throw new MwError("VALIDATION", "文稿行无法匹配识音结果");
    cursor += count;
    const startMs = Math.max(previousEnd, (chars[0]?.startMs ?? 0) - 60);
    const next = spoken[cursor]?.startMs;
    const endMs = Math.max(
      startMs + 1,
      next === undefined ? (chars.at(-1)?.startMs ?? startMs) + 300 : next - 60,
    );
    let index = 0;
    const charStartMs = [...text].map((c) => {
      if (SILENT.test(c))
        return Math.max(startMs, chars[Math.max(0, index - 1)]?.startMs ?? startMs);
      return Math.max(startMs, chars[index++]?.startMs ?? startMs);
    });
    previousEnd = endMs;
    return { text, startMs, endMs, charStartMs, split: false };
  });
}

const SILENT = /^[\p{P}\p{S}\p{Z}\s]$/u;
const norm = (c: string) => c.toLowerCase();

/**
 * 按响度找出说话的段落（源时间，毫秒）。20ms 一窗的 RMS，阈值取全段第 95 百分位的 10%（不低于 0.004），
 * 短于 minSilenceMs 的静音不算断开，两头各留 padMs。
 */
export function speechRegions(
  samples: Float32Array,
  sampleRate: number,
  o: { offsetMs?: number; minSilenceMs?: number; padMs?: number } = {},
): Region[] {
  const offset = o.offsetMs ?? 0;
  const minSilence = o.minSilenceMs ?? 200;
  const pad = o.padMs ?? 0;
  const win = Math.max(1, Math.round(sampleRate * 0.02));
  const winMs = (win / sampleRate) * 1000;
  const rms: number[] = [];
  for (let i = 0; i + win <= samples.length; i += win) {
    let sum = 0;
    for (let j = i; j < i + win; j++) sum += (samples[j] ?? 0) ** 2;
    rms.push(Math.sqrt(sum / win));
  }
  if (rms.length === 0) return [];
  // 用分位数不用峰值：一声咳嗽、拍桌子不会把阈值抬上去
  const sorted = rms.toSorted((a, b) => a - b);
  const p95 = sorted[Math.floor((sorted.length - 1) * 0.95)] ?? 0;
  const threshold = Math.max(p95 * 0.1, 0.004);
  const raw: Region[] = [];
  let from = -1;
  rms.forEach((v, k) => {
    if (v >= threshold && from < 0) from = k;
    if (v < threshold && from >= 0) {
      raw.push({ startMs: from * winMs, endMs: k * winMs });
      from = -1;
    }
  });
  if (from >= 0) raw.push({ startMs: from * winMs, endMs: rms.length * winMs });
  const merged: Region[] = [];
  for (const r of raw) {
    const last = merged.at(-1);
    if (last && r.startMs - last.endMs < minSilence) last.endMs = r.endMs;
    else merged.push({ ...r });
  }
  const total = rms.length * winMs;
  return merged.map((r) => ({
    startMs: Math.round(offset + Math.max(0, r.startMs - pad)),
    endMs: Math.round(offset + Math.min(total, r.endMs + pad)),
  }));
}

/** 把说话段落拼成不超过 maxMs 的识音小段，只在静音处切开（一段话本身超过 maxMs 时单独成段） */
export function chunkRegions(regions: Region[], maxMs = 20_000): Region[] {
  const out: Region[] = [];
  for (const r of regions) {
    const last = out.at(-1);
    if (last && r.endMs - last.startMs <= maxMs) last.endMs = r.endMs;
    else out.push({ ...r });
  }
  return out;
}

/** 识音结果展开成一个个字；一个 token 有几个字时（英文词片）平均分到下一个 token 开始之前 */
export function heardChars(tokens: AsrToken[], endMs: number): Spoken[] {
  const out: Spoken[] = [];
  tokens.forEach((t, i) => {
    const cs = [...t.text.trim()];
    const next = tokens[i + 1]?.startMs ?? Math.max(t.startMs, endMs);
    const voiced = cs.filter((c) => !SILENT.test(c));
    const step = voiced.length > 0 ? Math.max(0, next - t.startMs) / voiced.length : 0;
    let k = 0;
    for (const c of cs) {
      const last = out.at(-1);
      if (SILENT.test(c)) {
        if (last) last.punct += c;
        continue;
      }
      out.push({ c, startMs: Math.round(t.startMs + step * k), punct: "" });
      k++;
    }
  });
  return out;
}

export type ScriptDiff = {
  /** fixed = 识音认错的字，已按文稿改；missing = 文稿有、没识别到（漏读或没认出来）；extra = 念了、文稿没有（多读、改口） */
  kind: "fixed" | "missing" | "extra";
  script: string;
  heard: string;
  /** 大概在原片的什么时候（源时间） */
  atMs: number;
};

/**
 * 文稿校字：把识别出的字和文稿的字做编辑距离对齐。字以文稿为准（标点也用文稿的），
 * 时间用识音的；没对上的字按前后插值。对不上的地方列在 diffs 里给用户确认，不自己猜。
 */
export function alignScript(
  script: string,
  heard: Spoken[],
  onSteps?: (steps: { t: "=" | "~" | "-" | "+"; i: number; j: number }[]) => void,
): { spoken: Spoken[]; diffs: ScriptDiff[] } {
  // 文稿拆成发音字 + 后面跟的标点；换行当作句号
  const want: Spoken[] = [];
  for (const c of script.replace(/\s*\n\s*/g, "。")) {
    if (/\s/.test(c)) continue;
    const last = want.at(-1);
    if (SILENT.test(c)) {
      if (last) last.punct += c;
      continue;
    }
    want.push({ c, startMs: -1, punct: "" });
  }
  const n = want.length;
  const m = heard.length;
  const cost: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = 0; i <= n; i++) (cost[i] as Uint32Array)[0] = i;
  for (let j = 0; j <= m; j++) (cost[0] as Uint32Array)[j] = j;
  const same = (i: number, j: number) => norm(want[i]?.c ?? "") === norm(heard[j]?.c ?? "");
  for (let i = 1; i <= n; i++) {
    const row = cost[i] as Uint32Array;
    const up = cost[i - 1] as Uint32Array;
    for (let j = 1; j <= m; j++) {
      row[j] = Math.min(
        (up[j - 1] ?? 0) + (same(i - 1, j - 1) ? 0 : 1),
        (up[j] ?? 0) + 1,
        (row[j - 1] ?? 0) + 1,
      );
    }
  }
  // 回溯成一串步骤：= 对上，~ 认错，- 文稿有没听到，+ 听到文稿没有
  type Step = { t: "=" | "~" | "-" | "+"; i: number; j: number };
  const steps: Step[] = [];
  let i = n;
  let j = m;
  const at = (a: number, b: number) => cost[a]?.[b] ?? Number.POSITIVE_INFINITY;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && at(i, j) === at(i - 1, j - 1) + (same(i - 1, j - 1) ? 0 : 1)) {
      steps.push({ t: same(i - 1, j - 1) ? "=" : "~", i: i - 1, j: j - 1 });
      i--;
      j--;
    } else if (i > 0 && at(i, j) === at(i - 1, j) + 1) {
      steps.push({ t: "-", i: i - 1, j });
      i--;
    } else {
      steps.push({ t: "+", i, j: j - 1 });
      j--;
    }
  }
  steps.reverse();
  onSteps?.(steps);

  const known: (number | null)[] = new Array(n).fill(null);
  for (const s of steps) if (s.t === "=" || s.t === "~") known[s.i] = heard[s.j]?.startMs ?? null;
  // 连续的同类步骤合成一条差异
  const diffs: ScriptDiff[] = [];
  let k = 0;
  while (k < steps.length) {
    const s = steps[k] as Step;
    if (s.t === "=") {
      k++;
      continue;
    }
    let e = k;
    while (e < steps.length && steps[e]?.t !== "=") e++;
    const run = steps.slice(k, e);
    const scriptText = run
      .flatMap((x) => (x.t === "~" || x.t === "-" ? [want[x.i]?.c] : []))
      .join("");
    const heardText = run
      .flatMap((x) => (x.t === "~" || x.t === "+" ? [heard[x.j]?.c] : []))
      .join("");
    const firstHeard = run.find((x) => x.t !== "-");
    const atMs =
      (firstHeard ? heard[firstHeard.j]?.startMs : heard[Math.min(s.j, m - 1)]?.startMs) ?? 0;
    const kind = run.every((x) => x.t === "~")
      ? "fixed"
      : scriptText.length >= heardText.length
        ? "missing"
        : "extra";
    diffs.push({ kind, script: scriptText, heard: heardText, atMs });
    k = e;
  }

  // 插值没对上的字；时间倒退的当作没对上
  let floor = 0;
  for (let x = 0; x < n; x++) {
    const v = known[x];
    if (v === null || v === undefined) continue;
    if (v < floor) known[x] = null;
    else floor = v;
  }
  const first = heard[0]?.startMs ?? 0;
  const last = heard.at(-1)?.startMs ?? first;
  const spoken = want.map((w, x) => {
    const v = known[x];
    if (v !== null && v !== undefined) return { ...w, startMs: v };
    let a = x - 1;
    while (a >= 0 && known[a] == null) a--;
    let b = x + 1;
    while (b < n && known[b] == null) b++;
    const ta = a >= 0 ? (known[a] as number) : first;
    const tb = b < n ? (known[b] as number) : last;
    const ia = a >= 0 ? a : x - 1;
    return { ...w, startMs: Math.round(ta + ((tb - ta) * (x - ia)) / (b - ia)) };
  });
  return { spoken, diffs };
}

export type Line = {
  startMs: number;
  endMs: number;
  text: string;
  charStartMs: number[];
  /** 一句话太长、按字数切成了几行中的一行：切点是按词边界估的，值得看一眼读起来顺不顺 */
  split: boolean;
};

/** 文案定分条，口播额外内容按连续对齐片段处理。 */
export const DAILY_FILLER_CHARS = new Set([..."呃嗯啊哦噢额唉哎呀嘛吧呢哈"]);

export function scriptLinesWithExtras(
  script: string,
  title: string,
  heard: Spoken[],
  options: { keepShortExtras?: boolean } = {},
) {
  type Step = { t: "=" | "~" | "-" | "+"; i: number; j: number };
  let steps: Step[] = [];
  const { spoken, diffs } = alignScript(script, heard, (s) => {
    steps = s;
  });
  const texts = script
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const titleLines = title
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const clean = (s: string) => [...s].filter((c) => !SILENT.test(c)).join("");
  const candidates: { text: string; chars: Spoken[]; kind: string }[] = [];
  const scriptSlots = new Map<
    number,
    { candidate: (typeof candidates)[number]; charIndex: number; textIndex: number }
  >();
  const missingLines: string[] = [];
  let cursor = 0;
  for (const text of texts) {
    const length = [...clean(text)].length;
    const matched = steps.some(
      (s) => s.i >= cursor && s.i < cursor + length && (s.t === "=" || s.t === "~"),
    );
    if (matched) {
      const candidate = { text, chars: spoken.slice(cursor, cursor + length), kind: "script" };
      candidates.push(candidate);
      if (options.keepShortExtras) {
        let charIndex = 0;
        for (const [textIndex, ch] of [...text].entries()) {
          if (SILENT.test(ch)) continue;
          if (charIndex > 0)
            scriptSlots.set(cursor + charIndex, { candidate, charIndex, textIndex });
          charIndex++;
        }
      }
    } else missingLines.push(text);
    cursor += length;
  }
  const ignored: { text: string; atMs: number }[] = [];
  const spokenAdditions: { text: string; atMs: number; charStartMs: number[] }[] = [];
  const droppedFillers: { text: string; atMs: number }[] = [];
  const extras: { text: string; atMs: number; source: string }[] = [];
  const similar = (a: string, b: string) => {
    const x = [...a.toLowerCase()];
    const y = [...b.toLowerCase()];
    let row = Array.from({ length: y.length + 1 }, (_, i) => i);
    for (let i = 0; i < x.length; i++) {
      const next = [i + 1];
      for (let j = 0; j < y.length; j++)
        next.push(
          Math.min(
            (row[j + 1] ?? 0) + 1,
            (next[j] ?? 0) + 1,
            (row[j] ?? 0) + (x[i] === y[j] ? 0 : 1),
          ),
        );
      row = next;
    }
    return 1 - (row[y.length] ?? 0) / Math.max(x.length, y.length, 1);
  };
  const inlineExtras: { slot: NonNullable<ReturnType<typeof scriptSlots.get>>; chars: Spoken[] }[] =
    [];
  for (let k = 0; k < steps.length; ) {
    if (steps[k]?.t !== "+") {
      k++;
      continue;
    }
    const first = k;
    const chars: Spoken[] = [];
    while (steps[k]?.t === "+") {
      const h = heard[steps[k]!.j];
      if (h) chars.push(h);
      k++;
    }
    const text = chars.map((s) => s.c).join("");
    if (chars.length < 3) {
      const atMs = chars[0]?.startMs ?? 0;
      if (options.keepShortExtras) {
        if ([...text].every((c) => DAILY_FILLER_CHARS.has(c))) droppedFillers.push({ text, atMs });
        else spokenAdditions.push({ text, atMs, charStartMs: chars.map((c) => c.startMs) });
      } else ignored.push({ text, atMs });
      continue;
    }
    const slot = scriptSlots.get(steps[first]!.i);
    if (slot && steps[first - 1]?.t === "=" && steps[k]?.t === "=") {
      inlineExtras.push({ slot, chars });
      extras.push({ text, atMs: chars[0]!.startMs, source: "inline" });
      continue;
    }
    if (titleLines.length > 0 && similar(text, clean(titleLines.join(""))) >= 0.8) {
      let offset = 0;
      const total = [...clean(titleLines.join(""))].length;
      for (const line of titleLines) {
        const end = Math.round(((offset + [...clean(line)].length) / total) * chars.length);
        const begin = Math.round((offset / total) * chars.length);
        const part = chars.slice(begin, Math.max(begin + 1, end));
        offset += [...clean(line)].length;
        candidates.push({ text: line, chars: part, kind: "title" });
        extras.push({ text: line, atMs: part[0]?.startMs ?? 0, source: "title" });
      }
    } else {
      candidates.push({ text, chars, kind: "heard" });
      extras.push({ text, atMs: chars[0]?.startMs ?? 0, source: "heard" });
    }
  }
  // 从后往前插入，保留多个增词各自的原文索引和逐字时间。
  for (const { slot, chars } of inlineExtras.reverse()) {
    const letters = [...slot.candidate.text];
    letters.splice(slot.textIndex, 0, ...chars.map((c) => c.c));
    slot.candidate.text = letters.join("");
    slot.candidate.chars.splice(slot.charIndex, 0, ...chars);
  }
  candidates.sort((a, b) => (a.chars[0]?.startMs ?? 0) - (b.chars[0]?.startMs ?? 0));
  let previous = 0;
  const lines: Line[] = candidates.map((c, i) => {
    const startMs = Math.max(previous, (c.chars[0]?.startMs ?? 0) - 60);
    const next = candidates[i + 1]?.chars[0]?.startMs;
    const endMs = Math.max(
      startMs + 1,
      Math.min(
        (c.chars.at(-1)?.startMs ?? startMs) + 300,
        next === undefined ? Infinity : next - 60,
      ),
    );
    previous = endMs;
    let index = 0;
    const charStartMs = [...c.text].map((ch) => {
      if (SILENT.test(ch))
        return Math.max(startMs, c.chars[Math.max(0, index - 1)]?.startMs ?? startMs);
      const mapped = Math.min(
        c.chars.length - 1,
        Math.floor((index++ * c.chars.length) / Math.max([...clean(c.text)].length, 1)),
      );
      return Math.max(startMs, c.chars[mapped]?.startMs ?? startMs);
    });
    return { text: c.text, startMs, endMs, charStartMs, split: false };
  });
  return { lines, diffs, extras, ignored, missingLines, spokenAdditions, droppedFillers };
}

/** 断句的标点：顿号不断（「出发日期、集合地点」是一句） */
const BREAK = /[，。！？；：,.!?;:…—]/;

/** 连词、副词：在它前面断开读起来最顺 */
const LINE_START = /^(和|或|与|及|以及|并且|但是|而且|还有|才|就|也|都|还|再|又|却|没有|没|未|不)/;

const segmenter = new Intl.Segmenter("zh", { granularity: "word" });

// 系统分词器会把常见的复合词拆成单字；这些词不能在字幕断点处分开。
const KEEP_TOGETHER = ["评论区", "贴吧", "换汇", "取得时间"];

/** 词边界：返回可以断开的位置（在第 k 个字之后断开，0 < k < 字数） */
function wordBreaks(text: string): Set<number> {
  const out = new Set<number>();
  let k = 0;
  for (const s of segmenter.segment(text)) {
    k += [...s.segment].length;
    out.add(k);
  }
  const chars = [...text];
  for (const word of KEEP_TOGETHER) {
    const part = [...word];
    for (let i = 0; i <= chars.length - part.length; i++) {
      if (chars.slice(i, i + part.length).join("") !== word) continue;
      for (let k = i + 1; k < i + part.length; k++) out.delete(k);
    }
  }
  return out;
}

/** 分词结果里单独成词的字（下标） */
function singleCharWords(text: string): Set<number> {
  const out = new Set<number>();
  let k = 0;
  for (const s of segmenter.segment(text)) {
    const n = [...s.segment].length;
    if (n === 1) out.add(k);
    k += n;
  }
  return out;
}

/** 共用断点候选和代价；pauseAfter 返回断点前一个字之后的停顿。 */
export function captionBreakScores(
  text: string,
  pauseAfter: (k: number) => number,
  punctuationAfter: (k: number) => string = () => "",
) {
  const words = wordBreaks(text);
  const singles = singleCharWords(text);
  const chars = [...text];
  return [...words]
    .filter((k) => k > 0 && k < chars.length)
    .map((k) => {
      const pause = Math.min(pauseAfter(k - 1), 600) / 600;
      const list = punctuationAfter(k - 1).includes("、") ? 0.3 : 0;
      const good = LINE_START.test(chars.slice(k).join("")) ? 0.35 : 0;
      const weak = singles.has(k - 1) && singles.has(k) ? 0.1 : 0;
      return { at: k, cost: -pause * 0.3 + list - good + weak };
    });
}

/**
 * 断成一行一句的字幕：有标点（来自文稿）时在断句标点处断开，停顿只用来挑切点；
 * 没有标点（只有识音）时在停顿处断开。一句超过 maxChars 时在词边界上再切，优先切在两边字数接近、
 * 有停顿的地方。
 * 行尾的标点不显示，句中的顿号、问号保留在原处。regions 是说话段落，用来算停顿和每行念完的时刻。
 */
export function segmentLines(
  spoken: Spoken[],
  regions: Region[],
  o: { maxChars?: number; pauseMs?: number; leadMs?: number; tailMs?: number } = {},
): Line[] {
  const maxChars = o.maxChars ?? 14;
  const hasPunct = spoken.some((s) => BREAK.test(s.punct));
  // 有文稿时说话人在句中换气不另起一行（并列的几项之间常有停顿）
  const pauseMs = o.pauseMs ?? (hasPunct ? 1000 : 250);
  const lead = o.leadMs ?? 60;
  const tail = o.tailMs ?? 150;
  // 第 k 个字念完的时刻：所在说话段落的结尾和下一个字开始取早的那个
  const regionEnd = (ms: number) =>
    regions.find((r) => r.startMs <= ms + 1 && ms < r.endMs)?.endMs ?? null;
  const endOf = (k: number) => {
    const s = spoken[k] as Spoken;
    const next = spoken[k + 1]?.startMs ?? Number.POSITIVE_INFINITY;
    const re = regionEnd(s.startMs);
    return Math.min(next, re ?? s.startMs + 300);
  };
  const pauseAfter = (k: number) => {
    const next = spoken[k + 1];
    return next ? Math.max(0, next.startMs - endOf(k)) : 0;
  };

  // 先按标点和长停顿分句
  const clauses: [number, number][] = [];
  let from = 0;
  spoken.forEach((s, k) => {
    if (k === spoken.length - 1 || BREAK.test(s.punct) || pauseAfter(k) >= pauseMs) {
      clauses.push([from, k + 1]);
      from = k + 1;
    }
  });

  // 显示出来的字数：句中保留的顿号、问号也占一格
  const shown = (k: number) => 1 + (spoken[k]?.punct.replace(/[^、？！?!]/g, "").length ?? 0);

  // 太长的句子切成几行：先求最少几行，再在词边界里挑一组切点，各行长短最均匀、切点最自然
  const split = (a: number, b: number): [number, number][] => {
    const width = (x: number, y: number) => {
      let w = 0;
      for (let k = x; k < y; k++) w += k === y - 1 ? 1 : shown(k);
      return w;
    };
    if (width(a, b) <= maxChars) return [[a, b]];
    const len = b - a;
    const text = spoken
      .slice(a, b)
      .map((s) => s.c)
      .join("");
    const scored = captionBreakScores(
      text,
      (k) => pauseAfter(a + k),
      (k) => spoken[a + k]?.punct ?? "",
    );
    const cands = scored.map((item) => item.at);
    const breakCost = (k: number) => scored.find((item) => item.at === k)?.cost ?? 0;
    let best: number[] | null = null;
    let bestCost = Number.POSITIVE_INFINITY;
    for (let n = 2; n <= len && !best; n++) {
      const pick = (from: number, left: number, chosen: number[]) => {
        if (left === 0) {
          const cuts = [0, ...chosen, len];
          const ws = cuts.slice(1).map((c, i) => width(a + (cuts[i] ?? 0), a + c));
          if (ws.some((w) => w > maxChars || w < 3)) return;
          const total = ws.reduce((x, y) => x + y, 0);
          // 各条与平均长度的差，优先保持分段均衡。
          let c = ws.reduce((x, w) => x + Math.abs(w - total / n), 0) / (2 * total);
          ws.forEach((w, i) => {
            if (i > 0 && (ws[i - 1] ?? 0) > w) c += 0.06;
          });
          for (const k of chosen) c += breakCost(k);
          if (c < bestCost) {
            bestCost = c;
            best = chosen;
          }
          return;
        }
        for (const k of cands) if (k > from) pick(k, left - 1, [...chosen, k]);
      };
      pick(0, n - 1, []);
    }
    // 没有满足长度和词边界的切点时不能静默切开词语。
    if (!best) {
      throw new MwError("VALIDATION", `字幕「${text}」无法在词边界拆成每条 3–${maxChars} 字`, {
        hint: "请调整文稿或字幕字数设置后重试",
      });
    }
    const cuts: number[] = best;
    return [0, ...cuts].map((c, i) => [a + c, a + (cuts[i] ?? len)] as [number, number]);
  };

  const lines: Line[] = [];
  const parts = clauses.flatMap(([a, b]) => {
    const p = split(a, b);
    return p.map(([x, y]) => ({ a: x, b: y, split: p.length > 1 }));
  });
  for (const { a, b, split: cut } of parts) {
    const chars = spoken.slice(a, b);
    const first = chars[0];
    if (!first) continue;
    // 行尾标点不显示；句中标点只留顿号、问号、感叹号
    const text = chars
      .map((s, k) => s.c + (k < chars.length - 1 ? s.punct.replace(/[^、？！?!]/g, "") : ""))
      .join("");
    const charStartMs: number[] = [];
    chars.forEach((s, k) => {
      charStartMs.push(s.startMs);
      if (k < chars.length - 1)
        for (const _ of s.punct.replace(/[^、？！?!]/g, "")) charStartMs.push(s.startMs);
    });
    const prevEnd = lines.at(-1)?.endMs ?? 0;
    const startMs = Math.max(prevEnd, first.startMs - lead);
    const nextStart = spoken[b]?.startMs;
    const endMs = Math.max(
      startMs + 1,
      Math.min(
        endOf(b - 1) + tail,
        nextStart === undefined ? Number.POSITIVE_INFINITY : nextStart - lead,
      ),
    );
    lines.push({
      startMs,
      endMs: Math.round(endMs),
      text,
      charStartMs: charStartMs.map((v) => Math.max(startMs, v)),
      split: cut,
    });
  }
  return lines;
}
