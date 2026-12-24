export type DailyBlock = {
  date: string;
  titleLines: [string, string];
  bodyLines: string[];
  checked: boolean;
};

export class DailyScriptError extends Error {
  constructor(
    public readonly date: string,
    public readonly line: number,
    message: string,
  ) {
    super(`日期 ${date}，第 ${line} 行：${message}`);
    this.name = "DailyScriptError";
  }
}

/** 行号按原文件计数；日期块外只允许空行。 */
export function parseDailyBlocks(text: string): DailyBlock[] {
  const lines = text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?|\n/g, "\n")
    .split("\n")
    .flatMap((line) => {
      const match = /^(\d{8})\s*[-－]\s*(\S.*)$/.exec(line.trim());
      if (!match) return [line];
      const title = match[2]!.trim();
      const middle = title.length / 2;
      const boundaries = [...new Intl.Segmenter("zh", { granularity: "word" }).segment(title)]
        .map((part) => part.index)
        .filter((index) => index > 0);
      const punctuation = [...title.matchAll(/[，,、]/g)]
        .filter((m) => m.index > 0 && m.index + 1 < title.length)
        .sort((a, b) => Math.abs(a.index - middle) - Math.abs(b.index - middle))[0];
      const cut =
        punctuation?.index ??
        boundaries.sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle))[0] ??
        [...title].slice(0, Math.max(1, Math.floor([...title].length / 2))).join("").length;
      const second = title.slice(cut + (punctuation ? 1 : 0)).trim();
      return [`- [ ] ${match[1]}｜`, `【${title.slice(0, cut).trim()}`, `${second}】`];
    });
  const blocks: DailyBlock[] = [];
  const seen = new Set<string>();
  let i = 0;
  while (i < lines.length) {
    const line = (lines[i] ?? "").trim();
    if (!line) {
      i++;
      continue;
    }
    const header = /^-\s*\[([ xX])\]\s*(\d{8})｜\s*$/.exec(line);
    if (!header) throw new DailyScriptError("未知", i + 1, "日期块开头格式不正确");
    const date = header[2] ?? "";
    const headerLine = i + 1;
    if (seen.has(date)) throw new DailyScriptError(date, headerLine, "日期重复");
    seen.add(date);
    const checked = header[1]?.toLowerCase() === "x";
    i++;
    while (i < lines.length && !(lines[i] ?? "").trim()) i++;
    if (i >= lines.length || /^-\s*\[[ xX]\]\s*\d{8}｜/.test((lines[i] ?? "").trim())) {
      throw new DailyScriptError(date, Math.min(i + 1, lines.length), "标题缺失");
    }
    const titleStart = i + 1;
    const first = (lines[i] ?? "").trim();
    if (!first.startsWith("【"))
      throw new DailyScriptError(date, titleStart, "标题缺失：应以【开头");
    const titleLines: string[] = [];
    let closed = false;
    let separatelyBracketed = false;
    while (i < lines.length) {
      const s = (lines[i] ?? "").trim();
      if (!s || /^-\s*\[[ xX]\]\s*\d{8}｜/.test(s)) break;
      if (titleLines.length === 0 && s.endsWith("】")) separatelyBracketed = true;
      if (separatelyBracketed && titleLines.length > 0 && !s.startsWith("【")) break;
      if (
        (s.match(/【/g)?.length ?? 0) !==
          (titleLines.length === 0 || separatelyBracketed ? 1 : 0) ||
        (s.includes("】") && !s.endsWith("】"))
      ) {
        throw new DailyScriptError(date, i + 1, "标题括号格式不正确");
      }
      const value = s.replace(/^【/, "").replace(/】$/, "");
      if (!value || value.includes("】"))
        throw new DailyScriptError(date, i + 1, "标题内容或括号格式不正确");
      titleLines.push(value);
      i++;
      if (s.endsWith("】")) {
        closed = true;
        if (!separatelyBracketed || titleLines.length === 2) break;
      } else if (separatelyBracketed) {
        closed = false;
        break;
      }
    }
    if (!closed) throw new DailyScriptError(date, titleStart, "标题没有闭合");
    if (titleLines.length !== 2) throw new DailyScriptError(date, titleStart, "标题必须恰好两行");
    const bodyLines: string[] = [];
    while (i < lines.length && !/^-\s*\[[ xX]\]\s*\d{8}｜/.test((lines[i] ?? "").trim())) {
      const body = (lines[i] ?? "").trim();
      if (body) bodyLines.push(body);
      i++;
    }
    blocks.push({
      date,
      titleLines: [titleLines[0] ?? "", titleLines[1] ?? ""],
      bodyLines,
      checked,
    });
  }
  return blocks;
}

export function selectDailyBlock(blocks: readonly DailyBlock[], date: string): DailyBlock {
  const matches = blocks.filter((block) => block.date === date);
  if (!matches.length) throw new DailyScriptError(date, 0, "日期不存在（无对应行号）");
  if (matches.length > 1) throw new DailyScriptError(date, 0, "日期重复（块数据无行号）");
  return matches[0] as DailyBlock;
}
