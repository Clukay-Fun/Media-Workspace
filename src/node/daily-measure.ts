import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
type MeasureOptions = {
  fontPath: string;
  chromiumPath: string;
  tempRoot?: string;
  fontSize?: number;
  fontWeight?: number;
  stroke?: number;
};
/** 真实 Chromium 度量布局宽度与描边后墨迹宽度，取较大值。 */
export async function measureDailyWidths(
  texts: readonly string[],
  options: MeasureOptions,
): Promise<Map<string, number>> {
  const size = options.fontSize ?? 94;
  const widths = await measureDailySizes(texts, [size], options);
  return widths.get(size)!;
}

export async function measureDailySizes(
  texts: readonly string[],
  sizes: readonly number[],
  options: MeasureOptions,
): Promise<Map<number, Map<string, number>>> {
  const dir = await mkdtemp(join(options.tempRoot ?? tmpdir(), "mw-daily-measure-"));
  const font = await readFile(options.fontPath);
  const data = JSON.stringify([...new Set(texts)]).replaceAll("<", "\\u003c");
  const weight = options.fontWeight ?? 600;
  const stroke = options.stroke ?? 3;
  const html = `<!doctype html><meta charset="utf-8"><style>@font-face{font-family:Daily;src:url(data:font/woff2;base64,${font.toString("base64")});font-weight:${weight}}</style><pre id="result">pending</pre><script>
(async () => {
  try {
    await document.fonts.load('${weight} 94px Daily');
    if (!document.fonts.check('${weight} 94px Daily')) throw Error('font unavailable');
    const ctx = document.createElement('canvas').getContext('2d');
    const rows = ${JSON.stringify(sizes)}.map(size => {
      ctx.font = '${weight} ' + size + 'px Daily';
      return [size, ${data}.map(text => {
        const m = ctx.measureText(text);
        return [text, Math.max(m.width, m.actualBoundingBoxLeft + m.actualBoundingBoxRight + ${stroke * 2})];
      })];
    });
    document.getElementById('result').textContent = JSON.stringify(rows);
  } catch(e) { document.getElementById('result').textContent = 'ERROR:' + e.message; }
})();</script>`;
  const file = join(dir, "measure.html");
  await writeFile(file, html);
  const { stdout } = await run(
    options.chromiumPath,
    [
      "--headless",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      `--user-data-dir=${join(dir, "profile")}`,
      "--virtual-time-budget=10000",
      "--dump-dom",
      pathToFileURL(file).href,
    ],
    { maxBuffer: 128 * 1024 * 1024, timeout: 30000 },
  );
  const content = /<pre id="result">([\s\S]*?)<\/pre>/.exec(stdout)?.[1];
  if (!content || content === "pending" || content.startsWith("ERROR:"))
    throw new Error(`Chromium 字体度量失败：${content ?? "无结果"}`);
  const decoded = content
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
  const values: [number, [string, number][]][] = JSON.parse(decoded);
  return new Map(values.map(([size, widths]) => [size, new Map(widths)]));
}

/** 预先测量所有不超过 maxChars 的候选片段，供纯函数同步查表。 */
export function dailyMeasureCandidates(texts: readonly string[], maxChars = 9): string[] {
  const out = new Set<string>();
  for (const text of texts) {
    const chars = [...text];
    for (let i = 0; i < chars.length; i++)
      for (let end = i + 1; end <= Math.min(chars.length, i + maxChars); end++)
        out.add(chars.slice(i, end).join(""));
  }
  return [...out];
}
