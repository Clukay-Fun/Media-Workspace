import { createHash } from "node:crypto";
import { access, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { compile } from "../core/compile";
import { normalizeCaptionPunctuation, splitDailyCaptions } from "../core/daily-captions";
import { missingLineContext } from "../core/daily-missing";
import { parseDailyBlocks, selectDailyBlock } from "../core/daily-script";
import { insertShortSpoken } from "../core/daily-spoken";
import { planDailyTemplate } from "../core/daily-template";
import { Layout } from "../core/layout";
import { frameToMs } from "../core/time";
import { validate } from "../core/validate";
import {
  attachOutro,
  importAsset,
  lintDir,
  removeSilenceProject,
  transcribeProject,
} from "./actions";
import { hasAsrModel } from "./asr";
import {
  candidateScores,
  candidateVideoDuration,
  coverPngToJpg,
  makeCoverFirstFrame,
  prepareDailyCover,
} from "./daily-cover";
import { exportDeliverables } from "./daily-delivery";
import { dailyMeasureCandidates, measureDailyWidths } from "./daily-measure";
import {
  createDailyRun,
  type DailyRunRecord,
  type DailyStep,
  readDailyRun,
  writeDailyRun,
} from "./daily-runs";
import { loadDailyTemplate } from "./daily-template";
import { fontsDir, getFontCatalog, resolveStyleFaces } from "./fonts";
import { OutroDefault } from "./library";
import { probeMedia } from "./media";
import { mwHome } from "./paths";
import { applyToProject, initProject, loadProject } from "./store";

export function clippedByOutro(tl: ReturnType<typeof compile>) {
  if (!tl.outro) return [];
  return tl.captions.flatMap((c) => {
    if (c.hidden) return [];
    const clipped = Math.max(
      0,
      c.from + c.durationInFrames - Math.max(c.from, tl.outro?.from ?? Infinity),
    );
    return clipped
      ? [
          {
            code: "CAPTION_CLIPPED_BY_OUTRO",
            id: c.id,
            clippedMs: Math.round(frameToMs(clipped, tl.fps)),
          },
        ]
      : [];
  });
}

type Args = {
  date: string;
  videoPath: string;
  scriptPath?: string;
  scriptText?: string;
  coverAt?: number;
  deliverRoot?: string;
  export?: boolean;
  signal?: AbortSignal;
  onProgress?: (step: DailyStep) => void;
  deps?: {
    transcribe?: typeof transcribeProject;
    beforeStage?: (stage: string) => void | Promise<void>;
  };
};
export async function exportDaily(
  workDir: string,
  options: {
    deliverRoot?: string;
    replace?: boolean;
    revision?: number;
    onProgress?: (progress: number) => void;
  } = {},
) {
  const record = await readDailyRun(workDir);
  const result = await exportDeliverables({
    projectDir: String(record.projectDir),
    runDir: workDir,
    deliverRoot: options.deliverRoot ?? join(homedir(), "Desktop", "原片"),
    date: record.date,
    titleLines: record.titleLines as [string, string],
    coverPng: join(workDir, "cover.png"),
    coverJpg: join(workDir, "cover.jpg"),
    replaceExisting: options.replace,
    revision: options.revision,
    onProgress: options.onProgress,
  });
  if (result.ok) {
    record.status = "已导出";
    record.delivery = result;
    await writeDailyRun(workDir, record);
  }
  return result;
}
export async function runDaily(options: Args) {
  let location: { runId: string; workDir: string };
  try {
    location = await createDailyRun(join(mwHome(), "runs"), options.date);
  } catch (error) {
    return {
      ok: false as const,
      code: "DAILY_FAILED",
      stage: "预检",
      message: error instanceof Error ? error.message : String(error),
      hint: "检查日期与运行目录",
      runId: "",
      workDir: "",
      retryable: true,
    };
  }
  const { runId, workDir } = location;
  const record: DailyRunRecord = { runId, date: options.date, status: "运行中", steps: [] };
  let stage = "预检";
  const warnings: unknown[] = [],
    checks: unknown[] = [],
    review = {
      missingLines: [] as unknown[],
      extras: [] as unknown[],
      ignored: [] as unknown[],
      shortCues: [] as unknown[],
      failures: [] as unknown[],
      estimated: [] as unknown[],
      clippedByOutro: [] as unknown[],
      spokenAdditions: [] as unknown[],
      droppedFillers: [] as unknown[],
    };
  const started = Date.now();
  async function step<T>(name: string, fn: () => Promise<T>): Promise<T> {
    stage = name;
    if (options.signal?.aborted) throw new Error("操作已取消");
    const s: DailyStep = {
      stage: name,
      startedAt: new Date().toISOString(),
      endedAt: null,
      status: "running",
    };
    record.steps.push(s);
    options.onProgress?.(s);
    await writeDailyRun(workDir, record);
    try {
      await options.deps?.beforeStage?.(name);
      const result = await fn();
      s.status = "ok";
      return result;
    } catch (e) {
      s.status = "failed";
      throw e;
    } finally {
      s.endedAt = new Date().toISOString();
      options.onProgress?.(s);
      await writeDailyRun(workDir, record);
    }
  }
  try {
    const pre = await step("预检", async () => {
      const script = options.scriptText ?? (await readFile(options.scriptPath ?? "", "utf8"));
      const block = selectDailyBlock(parseDailyBlocks(script), options.date);
      const autoTitle = script
        .replace(/^\uFEFF/, "")
        .split(/\r\n?|\n/)
        .some((line) => new RegExp(`^${options.date}\\s*[-－]\\s*\\S`).test(line.trim()));
      if (autoTitle) {
        record.reviewPoints = [
          {
            kind: "title_auto_split",
            atMs: 0,
            text: block.titleLines.join(" / "),
            reason: "标题自动拆行，请确认",
          },
        ];
        warnings.push("标题自动拆行，请确认");
      }
      await access(options.videoPath);
      const probe = await probeMedia(options.videoPath);
      if (probe.kind !== "video") throw new Error("输入不是视频");
      if (probe.width !== 1080 || probe.height !== 1920)
        warnings.push("视频非 1080×1920，请检查画面比例");
      const library = join(mwHome(), "library");
      let template: Awaited<ReturnType<typeof loadDailyTemplate>>;
      try {
        template = await loadDailyTemplate(library);
      } catch (error) {
        throw new Error(
          `无法加载 ${join(library, "daily-template.json")}；请先用 ensureDailyTemplate 初始化：${String(error)}`,
        );
      }
      const layoutPath = join(library, "layout.json"),
        outroPath = join(library, "outro.json"),
        templatePath = join(library, "daily-template.json");
      const [layoutRaw, outroRaw, templateRaw] = await Promise.all([
        readFile(layoutPath),
        readFile(outroPath),
        readFile(templatePath),
      ]);
      const layout = Layout.parse(JSON.parse(layoutRaw.toString())),
        outro = OutroDefault.parse(JSON.parse(outroRaw.toString()));
      await access(outro.file);
      if (!hasAsrModel()) throw new Error("缺少本地识音模型，请设置 MW_MODELS_DIR");
      const catalog = await getFontCatalog(true);
      const title = resolveStyleFaces(template.styles.cover, catalog),
        caption = resolveStyleFaces(template.styles.caption, catalog);
      if (title.warnings.length || caption.warnings.length)
        throw new Error(
          `字体不可用：${[...title.warnings, ...caption.warnings].map((w) => w.requested).join("、")}；字体目录：${fontsDir()}`,
        );
      const titleFont = title.faces.find((f) => f.id === template.styles.cover.font.family)?.path,
        captionFont = caption.faces.find((f) => f.id === template.styles.caption.font.family)?.path;
      if (!titleFont || !captionFont) throw new Error("主字体路径不可用");
      const snapshots = {
        layout: JSON.parse(layoutRaw.toString()),
        outro: JSON.parse(outroRaw.toString()),
        template: JSON.parse(templateRaw.toString()),
        hashes: Object.fromEntries(
          [
            ["layout", layoutRaw],
            ["outro", outroRaw],
            ["template", templateRaw],
          ].map(([key, value]) => [
            key,
            createHash("sha256")
              .update(value as Buffer)
              .digest("hex"),
          ]),
        ),
      };
      record.snapshots = snapshots;
      await writeFile(join(workDir, "snapshots.json"), JSON.stringify(snapshots, null, 2));
      return { block, probe, template, layout, outro, titleFont, captionFont };
    });
    const projectDir = join(workDir, "project.mwproj");
    record.projectDir = projectDir;
    record.titleLines = pre.block.titleLines;
    await step("建工程", async () => {
      await initProject(projectDir);
      const p = await loadProject(projectDir);
      await importAsset(projectDir, options.videoPath, {
        id: "mainasset",
        source: "cli",
        actor: "daily",
        main: false,
        proxy: false,
      });
      const p2 = await loadProject(projectDir);
      await applyToProject(projectDir, {
        baseRevision: p2.revision,
        source: "cli",
        actor: "daily",
        ops: [
          {
            op: "item.add",
            track: "main",
            item: {
              id: "mainclip",
              type: "clip",
              asset: "mainasset",
              inMs: 0,
              outMs: pre.probe.durationMs,
              speed: pre.template.speed,
            },
          },
        ],
      });
      return p;
    });
    await step("标题", async () => {
      const p = await loadProject(projectDir);
      await applyToProject(projectDir, {
        baseRevision: p.revision,
        source: "cli",
        actor: "daily",
        ops: planDailyTemplate(p, pre.template, { titleLines: pre.block.titleLines, coverAtMs: 0 }),
      });
    });
    const recognized = await step("识音", async () => {
      const result = await (options.deps?.transcribe ?? transcribeProject)(projectDir, {
        source: "cli",
        actor: "daily",
        asset: "mainasset",
        script: pre.block.bodyLines.join("\n"),
        scriptLinesHeard: true,
        keepShortExtras: true,
        scriptTitle: pre.block.titleLines.join("\n"),
        layoutCaptionMaxChars: pre.layout.captionMaxChars ?? 16,
      });
      await writeFile(join(workDir, "transcribe.json"), JSON.stringify(result, null, 2));
      return result;
    });
    review.extras = recognized.extras ?? [];
    review.ignored = recognized.ignored ?? [];
    review.droppedFillers = recognized.droppedFillers ?? [];
    review.missingLines = recognized.missingLines ?? [];
    record.review = review;
    await writeDailyRun(workDir, record);
    const cover = await step("封面", async () => {
      const p = await loadProject(projectDir);
      const track = p.tracks.find((t) => t.kind === "caption");
      const end =
        recognized.lastTokenEndMs ??
        (track?.kind === "caption" ? Math.max(...track.items.map((c) => c.endMs)) : 0);
      if (recognized.lastTokenEndMs === undefined)
        warnings.push("识音未提供最后一字时长，封面时间使用字幕末端估算");
      const candidateStart = Date.now();
      const candidates = await candidateScores(
        options.videoPath,
        end,
        candidateVideoDuration(pre.probe),
      );
      const candidateMs = Date.now() - candidateStart;
      const chosen =
        options.coverAt ??
        candidates.candidates.find((c) => c.frame === candidates.recommended)?.atMs;
      if (chosen === undefined) throw new Error("没有可用封面候选");
      const rendered = await prepareDailyCover(
        projectDir,
        pre.block.titleLines,
        Math.round(chosen),
        join(workDir, "cover.png"),
        {
          fontPath: pre.titleFont,
          chromiumPath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          tempRoot: workDir,
          template: pre.template,
        },
      );
      await coverPngToJpg(join(workDir, "cover.png"), join(workDir, "cover.jpg"));
      return {
        sourceAtMs: chosen,
        fontSize: rendered.fit.size,
        timings: { candidateMs, measureMs: rendered.measureMs, renderMs: rendered.renderMs },
        candidates,
      };
    });
    await step("裁头尾", async () => {
      await removeSilenceProject(projectDir, {
        source: "cli",
        actor: "daily",
        edgesOnly: true,
        ...(pre.template.trim.keepMs === null ? {} : { keepMs: pre.template.trim.keepMs }),
      });
      const p = await loadProject(projectDir);
      const main = p.tracks.find((t) => t.kind === "video" && t.main);
      const clip =
        main?.kind === "video"
          ? main.items.find((i) => i.id === "mainclip" && i.type === "clip")
          : undefined;
      const track = p.tracks.find((t) => t.kind === "caption");
      const lastEnd =
        recognized.lastTokenEndMs ??
        (track?.kind === "caption" ? Math.max(...track.items.map((c) => c.endMs)) : 0);
      if (recognized.lastTokenEndMs === undefined)
        warnings.push("识音未提供逐字时长，尾部留量采用字幕末端估算，请复核");
      const target =
        lastEnd + (pre.outro.transitionIn?.durationMs ?? 0) + pre.template.trim.outroGapMs;
      const outMs = Math.min(pre.probe.durationMs, Math.ceil(target));
      if (target > pre.probe.durationMs)
        warnings.push(`原片不足以保留尾部：需要 ${target}ms，原片止于 ${pre.probe.durationMs}ms`);
      const ops: import("../core/ops").Op[] = [{ op: "cover.update", set: null }];
      if (clip && clip.type === "clip" && outMs > clip.outMs)
        ops.push({ op: "clip.trim", id: clip.id, outMs });
      await applyToProject(projectDir, {
        baseRevision: p.revision,
        source: "cli",
        actor: "daily",
        ops,
      });
    });
    const split = await step("字幕", async () => {
      const p = await loadProject(projectDir),
        track = p.tracks.find((t) => t.kind === "caption");
      if (!track || track.kind !== "caption") throw new Error("缺少字幕轨");
      const inserted = insertShortSpoken(track.items, recognized.spokenAdditions ?? []);
      const words = dailyMeasureCandidates(
        [...track.items, ...inserted.captions].map((c) => normalizeCaptionPunctuation(c.text)),
      );
      const widths = await measureDailyWidths(words, {
        fontPath: pre.captionFont,
        chromiumPath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        tempRoot: workDir,
      });
      const result = splitDailyCaptions({
        captions: inserted.captions,
        inlineTimes: recognized.extras?.filter((e) => e.source === "inline").map((e) => e.atMs),
        measureWidth: (t) => widths.get(t) ?? NaN,
      });
      const failedIds = new Set(result.failures.map((f) => f.id));
      if (failedIds.size) {
        const fallback = track.items.filter((c) => failedIds.has(c.id));
        const restored = splitDailyCaptions({
          captions: fallback,
          measureWidth: (t) => widths.get(t) ?? NaN,
        });
        for (const cap of fallback) {
          const idx = result.captions.findIndex((c) => c.id === cap.id);
          const pieces = restored.captions.filter(
            (c) => c.id === cap.id || c.id.startsWith(`${cap.id}-daily-`),
          );
          if (idx >= 0) result.captions.splice(idx, 1, ...pieces);
        }
      }
      review.spokenAdditions = inserted.applied.map((a) => ({
        ...a,
        reverted: failedIds.has(a.targetId),
      }));
      for (const failure of result.failures)
        warnings.push(`字幕 ${failure.id} 分屏失败：${failure.reason}，需要人工处理`);
      review.shortCues = result.shortCues;
      review.failures = result.failures;
      review.estimated = result.estimated;
      record.review = review;
      await writeDailyRun(workDir, record);
      await applyToProject(projectDir, {
        baseRevision: p.revision,
        source: "cli",
        actor: "daily",
        ops: [
          {
            op: "caption.add",
            track: track.id,
            mode: "replace",
            items: result.captions.map(({ id: _id, ...c }) => c),
          },
        ],
      });
      return result;
    });
    await step("片尾", async () => {
      await attachOutro(projectDir, {
        file: pre.outro.file,
        fadeMs: pre.outro.transitionIn?.durationMs ?? 0,
        source: "cli",
        actor: "daily",
      });
      const p = await loadProject(projectDir);
      if (p.outro)
        await applyToProject(projectDir, {
          baseRevision: p.revision,
          source: "cli",
          actor: "daily",
          ops: [
            {
              op: "outro.set",
              outro: {
                ...p.outro,
                transitionIn: pre.outro.transitionIn ?? undefined,
                gainDb: pre.outro.gainDb,
              },
            },
          ],
        });
    });
    await step("首帧", async () => {
      await makeCoverFirstFrame(projectDir, join(workDir, "cover.png"));
    });
    const final = await step("校验", async () => {
      const p = await loadProject(projectDir),
        v = validate(p);
      if (!v.ok) throw new Error(JSON.stringify(v.errors));
      const lint = await lintDir(projectDir, pre.layout);
      record.lint = lint;
      checks.push(...lint.issues.filter((x) => x.code === "SPEED_NOT_LAYOUT"));
      warnings.push(...lint.issues.filter((x) => x.code !== "SPEED_NOT_LAYOUT"));
      const tl = compile(p);
      review.missingLines = missingLineContext(
        pre.block.bodyLines,
        recognized.missingLines ?? [],
        tl,
      );
      const capTrack = p.tracks.find((t) => t.kind === "caption");
      if (capTrack?.kind === "caption") {
        const originalItems = capTrack.items;
        const locate = (atMs: number) => {
          const probe = structuredClone(p);
          const track = probe.tracks.find((t) => t.kind === "caption");
          if (!track || track.kind !== "caption" || !originalItems[0]) return null;
          track.items = [
            {
              ...originalItems[0],
              id: "spoken-probe",
              startMs: atMs,
              endMs: atMs + 1000,
              text: "测",
              charStartMs: [atMs],
              highlights: [],
            },
          ];
          const item = compile(probe).captions.find((c) => c.id === "spoken-probe");
          return item ? Math.round(frameToMs(item.from, tl.fps)) : null;
        };
        review.spokenAdditions = (
          review.spokenAdditions as {
            text: string;
            atMs: number;
            targetId: string;
            reverted: boolean;
            estimated: boolean;
            charStartMs: number[];
          }[]
        ).map((a) => {
          const sourceTime = a.charStartMs[0] ?? a.atMs;
          const approximateMs = a.reverted ? null : locate(sourceTime);
          const candidates = split.captions.filter(
            (c) => c.id === a.targetId || c.id.startsWith(`${a.targetId}-daily-`),
          );
          const affected = candidates.map((c) => {
            const i = split.captions.indexOf(c);
            const id = originalItems[i]?.id;
            const actual = tl.captions.find((item) => item.id === id);
            const chars = [...c.text];
            const term = [...a.text];
            const offset = chars.findIndex(
              (_, pos) =>
                chars.slice(pos, pos + term.length).join("") === a.text &&
                c.charStartMs?.[pos] === sourceTime,
            );
            const relative = offset >= 0 ? actual?.charStartMs?.[offset] : null;
            return {
              number: i + 1,
              text: c.text,
              wordMs:
                actual && relative != null
                  ? Math.round(frameToMs(actual.from, tl.fps) + relative)
                  : null,
              startMs: actual ? Math.round(frameToMs(actual.from, tl.fps)) : null,
              endMs: actual
                ? Math.round(frameToMs(actual.from + actual.durationInFrames, tl.fps))
                : null,
            };
          });
          const matched = affected.find(
            (c) =>
              c.text.includes(a.text) &&
              c.wordMs !== null &&
              c.startMs !== null &&
              c.endMs !== null &&
              c.startMs <= c.wordMs &&
              c.wordMs < c.endMs,
          );
          if (!a.reverted && !matched)
            warnings.push(`补入口播「${a.text}」无法定位到实际字幕，需人工核对`);
          return {
            text: a.text,
            sourceMs: a.atMs,
            timelineMs: matched?.wordMs ?? approximateMs,
            captionNumber: matched?.number ?? null,
            captions: affected.map(({ wordMs: _wordMs, ...caption }) => caption),
            estimated: a.estimated,
            reverted: a.reverted,
          };
        });
        review.droppedFillers = (review.droppedFillers as { text: string; atMs: number }[]).map(
          (f) => ({ text: f.text, sourceMs: f.atMs, timelineMs: locate(f.atMs) }),
        );
      }
      const clipped = clippedByOutro(tl);
      warnings.push(...clipped);
      review.clippedByOutro.push(...clipped);
      return {
        revision: p.revision,
        frames: { main: tl.mainEndFrame - 1, total: tl.durationInFrames },
      };
    });
    record.status = "待审";
    Object.assign(record, {
      revision: final.revision,
      review,
      cover,
      frames: final.frames,
      warnings,
      checks,
    });
    await writeDailyRun(workDir, record);
    const delivery = options.export
      ? await step("导出", async () => {
          const result = await exportDaily(workDir, { deliverRoot: options.deliverRoot });
          if (!result.ok) throw new Error(`导出失败：${result.message}`);
          return result;
        })
      : undefined;
    if (delivery?.ok) {
      record.status = "已导出";
      record.delivery = delivery;
      await writeDailyRun(workDir, record);
    }
    record.timings = {
      perStage: Object.fromEntries(
        record.steps.map((s) => [
          s.stage,
          s.endedAt ? Date.parse(s.endedAt) - Date.parse(s.startedAt) : 0,
        ]),
      ),
      totalMs: Date.now() - started,
    };
    await writeDailyRun(workDir, record);
    return {
      ok: true as const,
      runId,
      status: delivery?.ok ? "已导出" : "待审",
      projectDir,
      revision: final.revision,
      workDir,
      steps: record.steps,
      warnings,
      checks,
      review,
      splitCaptions: split.captions,
      cover,
      frames: final.frames,
      timings: {
        perStage: Object.fromEntries(
          record.steps.map((s) => [
            s.stage,
            s.endedAt ? Date.parse(s.endedAt) - Date.parse(s.startedAt) : 0,
          ]),
        ),
        totalMs: Date.now() - started,
      },
      delivery,
    };
  } catch (error) {
    record.status = "失败";
    record.error = String(error);
    record.failedStage = stage;
    await writeDailyRun(workDir, record);
    return {
      ok: false as const,
      code: "DAILY_FAILED",
      stage,
      message: error instanceof Error ? error.message : String(error),
      hint: "检查运行记录后重新运行",
      runId,
      workDir,
      retryable: true,
    };
  }
}
