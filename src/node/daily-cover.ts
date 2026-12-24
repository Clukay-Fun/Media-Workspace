import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { MwError } from "../core/errors";
import { coverProject } from "./actions";

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) &&
    !isAbsolute(rel)
  );
}

/** 限制封面渲染的临时目录；runsRoot 供隔离测试使用。 */
export async function assertSafeCoverProject(
  dir: string,
  runsRoot = join(homedir(), "MediaWorkspace", "runs"),
): Promise<void> {
  const root = await realpath(runsRoot);
  const project = await realpath(dir);
  if (!inside(root, project))
    throw new MwError("VALIDATION", `工程路径不在 runs 内：${project}`, { path: project });
  for (const name of ["cache", "cache/stills"]) {
    const path = join(project, name);
    try {
      const stat = await lstat(path);
      if (stat.isSymbolicLink() || !stat.isDirectory())
        throw new MwError("VALIDATION", `缓存路径不是实际目录：${path}`, { path });
      const actual = await realpath(path);
      if (!inside(project, actual))
        throw new MwError("VALIDATION", `缓存路径不在工程内：${path} → ${actual}`, { path });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

export async function exportDailyCover(dir: string, out: string) {
  await assertSafeCoverProject(dir);
  return coverProject(dir, { out: resolve(out) });
}

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { coverCandidateTimes, fitCoverFont, scoreCoverCandidates } from "../core/daily-cover";
import { type DailyTemplate, DEFAULT_DAILY_TEMPLATE } from "../core/daily-template";
import type { Op } from "../core/ops";
import { frameToMs } from "../core/time";
import { measureDailySizes } from "./daily-measure";
import { applyToProject, loadProject } from "./store";

const run = promisify(execFile);

export function candidateVideoDuration(probe: { videoDurationMs?: number; durationMs: number }) {
  return probe.videoDurationMs ?? probe.durationMs;
}

export async function candidateScores(
  file: string,
  speechEndMs: number,
  durationMs: number,
  fps = 30,
) {
  const candidates = coverCandidateTimes({ speechEndMs, durationMs, fps });
  const last = Math.max(0, Math.ceil((durationMs * fps) / 1000) - 1);
  const readFrame = async (frame: number) => {
    const { stdout } = await run(
      process.env.MW_FFMPEG ?? "ffmpeg",
      [
        "-v",
        "error",
        "-ss",
        String(frameToMs(Math.max(0, Math.min(last, frame)), fps) / 1000),
        "-i",
        file,
        "-frames:v",
        "1",
        "-vf",
        "scale=270:480,format=gray",
        "-f",
        "rawvideo",
        "pipe:1",
      ],
      { encoding: "buffer", maxBuffer: 1024 * 1024 },
    );
    return stdout;
  };
  const read = async (frame: number) => {
    const requested = Math.max(0, Math.min(last, frame));
    const first = await readFrame(requested);
    if (first.length === 270 * 480) return first;
    const adjacent = requested > 0 ? requested - 1 : requested + 1;
    if (adjacent > last)
      throw new Error(
        `封面候选帧 ${requested} 灰度数据 ${first.length} 字节，应为 129600 字节；没有相邻帧`,
      );
    const retry = await readFrame(adjacent);
    if (retry.length !== 270 * 480)
      throw new Error(
        `封面候选帧 ${requested} 灰度数据 ${first.length} 字节，应为 129600 字节；重试相邻帧 ${adjacent} 得到 ${retry.length} 字节`,
      );
    return retry;
  };
  const gray = await Promise.all(
    candidates.candidates.map(async ({ frame }) => ({
      frame,
      pixels: await read(frame),
      before: await read(frame - 2),
      after: await read(frame + 2),
      width: 270,
      height: 480,
    })),
  );
  return { ...candidates, ...scoreCoverCandidates(gray) };
}

export async function prepareDailyCover(
  dir: string,
  lines: [string, string],
  atMs: number,
  out: string,
  opts: { fontPath: string; chromiumPath: string; tempRoot?: string; template?: DailyTemplate },
) {
  await assertSafeCoverProject(dir);
  const p = await loadProject(dir);
  const template = opts.template ?? DEFAULT_DAILY_TEMPLATE;
  const sizes: number[] = [];
  for (
    let size = template.styles.cover.font.size;
    size >= template.coverFit.minPx;
    size -= template.coverFit.stepPx
  )
    sizes.push(size);
  const measureStart = Date.now();
  const measured = await measureDailySizes(lines, sizes, { ...opts, fontWeight: 900, stroke: 5 });
  const measureMs = Date.now() - measureStart;
  const fit = fitCoverFont(lines, (text, size) => measured.get(size)?.get(text) ?? NaN, {
    start: template.styles.cover.font.size,
    min: template.coverFit.minPx,
    step: template.coverFit.stepPx,
    maxWidth: template.styles.cover.layout.maxWidth,
  });
  if (!fit.ok) throw new MwError("VALIDATION", `封面文字超宽：${JSON.stringify(fit.failures)}`);
  const style = template.styles.cover;
  const ops: Op[] = [
    p.styles["daily-cover"]
      ? {
          op: "style.update",
          id: "daily-cover",
          set: { ...style, font: { ...style.font, size: fit.size } },
        }
      : {
          op: "style.add",
          id: "daily-cover",
          style: { ...style, font: { ...style.font, size: fit.size } },
        },
    {
      op: "cover.update",
      set: {
        atMs,
        title: {
          template: "title-bar",
          style: "daily-cover",
          props: { lines, bar: template.coverBand },
        },
      },
    },
  ];
  await applyToProject(dir, { ops, baseRevision: p.revision, source: "cli", actor: "daily-cover" });
  const renderStart = Date.now();
  const output = await exportDailyCover(dir, out);
  return { ...output, fit, measureMs, renderMs: Date.now() - renderStart };
}
export async function coverPngToJpg(png: string, jpg: string) {
  await run(process.env.MW_FFMPEG ?? "ffmpeg", [
    "-nostdin",
    "-v",
    "error",
    "-n",
    "-i",
    png,
    "-vf",
    "scale=1080:1920",
    "-q:v",
    "2",
    jpg,
  ]);
}
export async function makeCoverFirstFrame(dir: string, png: string, runsRoot?: string) {
  await assertSafeCoverProject(dir, runsRoot);
  const p = await loadProject(dir);
  const main = p.tracks.find((t) => t.kind === "video" && t.main);
  if (!main || main.kind !== "video") throw new MwError("VALIDATION", "缺少主轨");
  const intro = main.items.find((i) => i.id === "intro-cover");
  const hash = createHash("sha256")
    .update(await readFile(png))
    .digest("hex");
  if (intro && intro.type === "clip" && p.assets[intro.asset]?.fingerprint === hash)
    return { changed: false, revision: p.revision };
  const cache = join(dir, "cache", "media");
  await mkdir(cache, { recursive: true });
  const file = join(cache, `intro-cover-${hash}.mp4`);
  try {
    await run(process.env.MW_FFMPEG ?? "ffmpeg", [
      "-nostdin",
      "-v",
      "error",
      "-n",
      "-loop",
      "1",
      "-framerate",
      "30",
      "-i",
      png,
      "-frames:v",
      "1",
      "-vf",
      "scale=1080:1920",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-an",
      file,
    ]);
  } catch (e) {
    if ((e as Error).message.includes("already exists")) {
    } else throw e;
  }
  const probe = JSON.parse(
    (
      await run(process.env.MW_FFPROBE ?? "ffprobe", [
        "-v",
        "error",
        "-count_frames",
        "-show_entries",
        "stream=codec_type,nb_read_frames",
        "-of",
        "json",
        file,
      ])
    ).stdout,
  ) as { streams: { codec_type: string; nb_read_frames?: string }[] };
  if (
    probe.streams.length !== 1 ||
    probe.streams[0]?.codec_type !== "video" ||
    probe.streams[0]?.nb_read_frames !== "1"
  )
    throw new MwError("MEDIA", "封面素材必须恰好一帧且无音轨");
  const assetId = `cover-${hash.slice(0, 16)}`;
  const ops: Op[] = [];
  if (!p.assets[assetId])
    ops.push({
      op: "asset.add",
      id: assetId,
      asset: {
        kind: "video",
        path: file,
        fingerprint: hash,
        probe: { durationMs: 33, width: 1080, height: 1920, fps: 30, hasAudio: false },
      },
    });
  if (intro)
    ops.push({
      op: "item.update",
      id: "intro-cover",
      set: { asset: assetId, inMs: 0, outMs: 33, speed: 1 },
    });
  else
    ops.push({
      op: "item.add",
      track: main.id,
      index: 0,
      item: { id: "intro-cover", type: "clip", asset: assetId, inMs: 0, outMs: 33, speed: 1 },
    });
  if (intro && intro.type === "clip" && intro.asset !== assetId) {
    const oldAsset = intro.asset;
    const usedElsewhere =
      p.outro?.asset === oldAsset ||
      p.tracks.some((track) =>
        track.items.some(
          (item) => item.id !== "intro-cover" && "asset" in item && item.asset === oldAsset,
        ),
      );
    if (!usedElsewhere) ops.push({ op: "asset.remove", id: oldAsset });
  }
  const clip = main.items.find((i) => i.id !== "intro-cover" && i.type === "clip");
  if (clip)
    for (const track of p.tracks)
      if (track.kind === "overlay")
        for (const item of track.items)
          if (item.template === "title-bar" && "ms" in item.at && item.at.ms === 0)
            ops.push({
              op: "item.update",
              id: item.id,
              set: { at: { clip: clip.id, offsetMs: 0 } },
            });
  const applied = await applyToProject(dir, {
    ops,
    baseRevision: p.revision,
    source: "cli",
    actor: "daily-cover",
  });
  return { changed: true, revision: applied.revision, file, probe };
}
