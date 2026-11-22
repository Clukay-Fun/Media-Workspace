import { execFile } from "node:child_process";
import { access, copyFile, mkdir, readdir, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { compile } from "../core/compile";
import {
  checkDeliveryFiles,
  checkJpgDimensions,
  checkSrt,
  deliveryName,
} from "../core/daily-checks";
import { computeSrtCues } from "../core/daily-timeline";
import { formatSrt } from "../core/srt";
import { frameToMs } from "../core/time";
import { exportProject } from "./actions";
import { loadProject, readHistory } from "./store";

const run = promisify(execFile);
const exists = async (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );
/** 先搬走旧目录，发布失败时立即恢复。 */
export async function publishDelivery(
  staging: string,
  target: string,
  backup: string | undefined,
  move: typeof rename = rename,
): Promise<void> {
  let moved = false;
  try {
    if (await exists(target)) {
      if (!backup) throw new Error(`交付目录已存在：${target}`);
      if (await exists(backup)) throw new Error(`备份路径已存在：${backup}`);
      await move(target, backup);
      moved = true;
    }
    await move(staging, target);
  } catch (error) {
    if (moved && backup) {
      try {
        await move(backup, target);
      } catch (restoreError) {
        throw new Error(`恢复失败，备份保留在 ${backup}：${String(restoreError)}`);
      }
    }
    throw error;
  }
}

type Probe = {
  streams: {
    codec_type: string;
    codec_name: string;
    pix_fmt?: string;
    width?: number;
    height?: number;
    r_frame_rate?: string;
    avg_frame_rate?: string;
    duration?: string;
  }[];
  format?: { duration?: string };
};
export async function exportDeliverables(options: {
  projectDir: string;
  runDir: string;
  deliverRoot: string;
  date: string;
  titleLines: [string, string];
  coverPng: string;
  coverJpg?: string;
  replaceExisting?: boolean;
  concurrency?: number;
  revision?: number;
  onProgress?: (progress: number) => void;
}) {
  const start = Date.now(),
    checks: string[] = [];
  let stage = "准备",
    backup: string | undefined,
    target: string | undefined,
    moved = false;
  let renderMs = 0,
    audioFitMs = 0;
  try {
    const name = deliveryName(options.date, options.titleLines);
    const current = await loadProject(options.projectDir);
    const project =
      options.revision === undefined || options.revision === current.revision
        ? current
        : await readHistory(options.projectDir, options.revision);
    let timeline = compile(project),
      revision = project.revision;
    let revisionChanged = false;
    const staging = join(
      resolve(options.runDir),
      "staging",
      `job-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      name,
    );
    target = join(resolve(options.deliverRoot), name);
    if (!(await exists(resolve(options.deliverRoot))))
      throw new Error(`交付根目录不存在：${resolve(options.deliverRoot)}`);
    if (await exists(staging)) throw new Error(`暂存目录已存在：${staging}`);
    await mkdir(staging, { recursive: true });
    if ((await exists(target)) && !options.replaceExisting)
      throw new Error(`交付目录已存在：${target}`);
    stage = "SRT";
    const cues = computeSrtCues(timeline),
      srt = formatSrt(cues);
    if (!checkSrt(srt)) throw new Error("SRT 往返或内容校验失败");
    await writeFile(join(staging, `${name}.srt`), srt, "utf8");
    checks.push("SRT 往返和时间线");
    stage = "MP4 导出";
    const temp = join(resolve(options.runDir), `render-r${revision}-${Date.now()}.mp4`),
      t0 = Date.now();
    const rendered = await exportProject(options.projectDir, {
      out: temp,
      concurrency: options.concurrency,
      snapshot: project,
      x264Preset: "veryfast",
      onProgress: ({ progress }) => options.onProgress?.(progress),
    });
    renderMs = Date.now() - t0;
    if (rendered.revision !== revision) {
      revisionChanged = true;
      const current = await loadProject(options.projectDir);
      const renderedProject =
        current.revision === rendered.revision
          ? current
          : await readHistory(options.projectDir, rendered.revision);
      timeline = compile(renderedProject);
      revision = rendered.revision;
      const updatedSrt = formatSrt(computeSrtCues(timeline));
      if (!checkSrt(updatedSrt)) throw new Error("渲染快照的 SRT 校验失败");
      await writeFile(join(staging, `${name}.srt`), updatedSrt, "utf8");
    }
    if (rendered.frames !== timeline.durationInFrames) throw new Error("导出帧数与渲染快照不一致");
    stage = "音频对齐";
    const seconds = frameToMs(timeline.durationInFrames, timeline.fps) / 1000,
      video = join(staging, `${name}.mp4`),
      t1 = Date.now();
    await run(process.env.MW_FFMPEG ?? "ffmpeg", [
      "-v",
      "error",
      "-i",
      temp,
      "-map",
      "0:v:0",
      "-map",
      "0:a:0",
      "-c:v",
      "copy",
      "-af",
      `atrim=duration=${seconds.toFixed(6)},asetpts=PTS-STARTPTS`,
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      "-t",
      seconds.toFixed(6),
      "-movflags",
      "+faststart",
      video,
    ]);
    audioFitMs = Date.now() - t1;
    stage = "JPG";
    const jpg = join(staging, `${name}.jpg`);
    if (options.coverJpg) await copyFile(options.coverJpg, jpg);
    else
      await run(process.env.MW_FFMPEG ?? "ffmpeg", [
        "-v",
        "error",
        "-i",
        options.coverPng,
        "-q:v",
        "2",
        jpg,
      ]);
    stage = "校验";
    const probe = async (file: string): Promise<Probe> =>
      JSON.parse(
        (
          await run(process.env.MW_FFPROBE ?? "ffprobe", [
            "-v",
            "error",
            "-show_streams",
            "-show_format",
            "-of",
            "json",
            file,
          ])
        ).stdout,
      );
    const info = await probe(video),
      v = info.streams.find((s) => s.codec_type === "video"),
      a = info.streams.find((s) => s.codec_type === "audio");
    if (
      !v ||
      !a ||
      v.codec_name !== "h264" ||
      v.pix_fmt !== "yuv420p" ||
      v.width !== 1080 ||
      v.height !== 1920 ||
      v.r_frame_rate !== "30/1" ||
      v.avg_frame_rate !== "30/1" ||
      a.codec_name !== "aac"
    )
      throw new Error("MP4 视频或音频规格不符");
    const difference = Math.abs(Number(v.duration) - Number(a.duration));
    if (!Number.isFinite(difference) || difference >= 0.001)
      throw new Error(`音视频流时长差 ${difference} 秒，未小于 1ms`);
    const decoded = await run(
      process.env.MW_FFMPEG ?? "ffmpeg",
      [
        "-v",
        "error",
        "-xerror",
        "-i",
        video,
        "-map",
        "0:v:0",
        "-map",
        "0:a:0",
        "-fps_mode",
        "passthrough",
        "-progress",
        "pipe:1",
        "-nostats",
        "-f",
        "null",
        "-",
      ],
      { maxBuffer: 4 * 1024 * 1024 },
    );
    const frames = Number([...decoded.stdout.matchAll(/^frame=(\d+)\s*$/gm)].at(-1)?.[1]);
    if (frames !== timeline.durationInFrames) throw new Error("完整解码帧数与时间线不一致");
    const image = (await probe(jpg)).streams.find((s) => s.codec_type === "video");
    if (
      !image ||
      image.codec_name !== "mjpeg" ||
      !checkJpgDimensions(image.width ?? 0, image.height ?? 0)
    )
      throw new Error("JPG 尺寸不符");
    if (!checkDeliveryFiles(name, await readdir(staging))) throw new Error("交付文件集合不符");
    checks.push(
      `MP4 ${frames} 帧，音视频差 ${difference * 1000}ms，容器 ${info.format?.duration ?? "未知"} 秒，完整解码通过`,
      "JPG 尺寸",
      "文件集合",
    );
    let stale = revisionChanged || (await loadProject(options.projectDir)).revision !== revision;
    stage = "发布";
    if (await exists(target)) {
      if (!options.replaceExisting) throw new Error(`交付目录已存在：${target}`);
      const backupDir = join(resolve(options.runDir), "backup");
      await mkdir(backupDir, { recursive: true });
      backup = join(backupDir, `${name}-${Date.now()}`);
    }
    await publishDelivery(staging, target, backup);
    stale ||= await loadProject(options.projectDir).then(
      (current) => current.revision !== revision,
      () => true,
    );
    return {
      ok: true as const,
      deliverDir: target,
      files: [
        join(target, `${name}.mp4`),
        join(target, `${name}.srt`),
        join(target, `${name}.jpg`),
      ],
      revision,
      frames: timeline.durationInFrames,
      checks,
      timings: { renderMs, audioFitMs, totalMs: Date.now() - start },
      stale,
    };
  } catch (e) {
    const error = e as NodeJS.ErrnoException;
    return {
      ok: false as const,
      stage,
      code: error.code ?? "DELIVERY_FAILED",
      message: error.message,
      hint:
        error.code === "EXDEV"
          ? "跨磁盘不支持原子发布，请将 runs 和交付目录放在同一磁盘"
          : moved
            ? `备份位于 ${backup}，自动恢复失败，请人工恢复`
            : "检查错误后重试",
    };
  }
}
