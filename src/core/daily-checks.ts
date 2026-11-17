import { formatSrt, parseSrt } from "./srt";
export function deliveryName(date: string, titleLines: readonly [string, string]): string {
  if (!/^\d{8}$/.test(date)) throw new Error("日期必须为八位数字");
  const title = titleLines
    .join("")
    .replace(/[\/\\:*?"<>|\x00-\x1f\x7f-\x9f]/g, "")
    .replace(/^[. ]+|[. ]+$/g, "");
  if (!title) throw new Error("标题为空");
  return `${date}-${title}`;
}
export function checkDeliveryFiles(name: string, files: readonly string[]): boolean {
  return (
    JSON.stringify([...files].sort()) ===
    JSON.stringify([`${name}.mp4`, `${name}.srt`, `${name}.jpg`].sort())
  );
}
export function checkJpgDimensions(width: number, height: number): boolean {
  return width === 1080 && height === 1920;
}
export function checkSrt(srt: string): boolean {
  const cues = parseSrt(srt);
  return (
    cues.length > 0 &&
    cues.every(
      (c, i) =>
        c.text.trim() !== "" &&
        !/[\r\n]/.test(c.text) &&
        ![...c.text].some((x) => x !== "、" && /[\p{P}~～]/u.test(x)) &&
        c.endMs > c.startMs &&
        (i === 0 || c.startMs >= (cues[i - 1]?.endMs ?? 0)),
    ) &&
    formatSrt(cues) === srt
  );
}
