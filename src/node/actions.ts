import { execFile } from "node:child_process";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { FontWarning } from "../core/api";
import { type AspectName, builtinStyles, planAspect, scaleGuides } from "../core/aspect";
import { compile, type ResolvedTimeline } from "../core/compile";
import { coverView } from "../core/cover";
import { croppedSize } from "../core/crop";
import { MwError } from "../core/errors";
import { type FramePlan, planFrame, typicalFace } from "../core/frame";
import type { Layout, LayoutFace } from "../core/layout";
import { lintProject } from "../core/lint";
import { applyOps, Op } from "../core/ops";
import { BUILTIN_STYLES } from "../core/presets";
import { SAFE_AREA, SAFE_AREA_LANDSCAPE, safeAreaFor } from "../core/safe-area";
import { type Caption, isMainClip, type MainClip, type Project } from "../core/schema";
import {
  detectSilence,
  edgeCutRanges,
  edgeSilences,
  extendSilentTail,
  silenceCutRanges,
} from "../core/silence";
import { AnimPresetName, charsPerLine, TextStyle } from "../core/text-style";
import { frameToMs, msToFrame } from "../core/time";
import {
  alignScript,
  normalizeScript,
  type ScriptDiff,
  scriptLines,
  scriptLinesWithExtras,
  segmentLines,
} from "../core/transcribe";
import { validate } from "../core/validate";
import { PROJECT_FORMAT_VERSION } from "../core/version";
import { overlayAssets, overlayBounds, TEMPLATE_NAMES, TEMPLATES } from "../templates";
import { alignCaptions, transcribeFile } from "./asr";
import { detectFaces, readFaces } from "./faces";
import { fontWarningsForStyles, getFontCatalog } from "./fonts";
import { getDefaultOutro, getLayout } from "./library";
import { decodeAudioSamples, importMedia, probeMedia } from "./media";
import { projectFiles, resolveProjectDir } from "./paths";
import { exportVideo, type ExportOptions as RenderOptions, renderStills } from "./render";
import {
  applyToProject,
  emptyProject,
  initProject,
  listHistory,
  loadEditor,
  loadProject,
  loadReview,
  readHistory,
  type Source,
  saveEditor,
} from "./store";

export type { CompareProjectOptions } from "./compare";
export { compareProject } from "./compare";

// CLI、MCP、本地服务共用的操作（AGENTS.md 第 2 节：三个外壳只做参数解析和输出格式）。

const run = promisify(execFile);
export const templateOpts = {
  templates: TEMPLATE_NAMES,
  templateAssets: overlayAssets,
  templateSizes: (t: string) => TEMPLATES[t]?.meta.sizes,
};

export type Actor = { source: Source; actor: string };

type SourceRange = { startMs: number; endMs: number };

/** 比这短的静音切口不剪 */
const MIN_CUT_MS = 80;

/** 从静音候选里减去字幕对应的说话区间；逐字时间按末字起点额外保留 250ms。 */
export function protectCaptionSpeechRanges(
  ranges: readonly SourceRange[],
  captions: readonly Pick<Caption, "startMs" | "endMs" | "charStartMs">[],
): SourceRange[] {
  const speech = captions
    .map((caption) => {
      const starts = caption.charStartMs?.filter(Number.isFinite) ?? [];
      if (starts.length === 0) return { startMs: caption.startMs, endMs: caption.endMs };
      return {
        startMs: Math.max(0, Math.min(...starts) - 50),
        endMs: Math.max(...starts) + 250,
      };
    })
    .filter((range) => range.endMs > range.startMs)
    .sort((a, b) => a.startMs - b.startMs);
  const merged: SourceRange[] = [];
  for (const range of speech) {
    const previous = merged.at(-1);
    if (previous && range.startMs <= previous.endMs) {
      previous.endMs = Math.max(previous.endMs, range.endMs);
    } else {
      merged.push({ ...range });
    }
  }

  return ranges.flatMap((range) => {
    if (range.endMs <= range.startMs) return [];
    let cursor = range.startMs;
    const safe: SourceRange[] = [];
    for (const spoken of merged) {
      if (spoken.endMs <= cursor) continue;
      if (spoken.startMs >= range.endMs) break;
      if (spoken.startMs > cursor) {
        safe.push({ startMs: cursor, endMs: Math.min(spoken.startMs, range.endMs) });
      }
      cursor = Math.max(cursor, spoken.endMs);
      if (cursor >= range.endMs) break;
    }
    if (cursor < range.endMs) safe.push({ startMs: cursor, endMs: range.endMs });
    return safe;
  });
}

/** 导入素材：probe、必要时转标准化文件和代理，然后提交 asset.add */
/** 新建工程：默认复制内置样式，字幕轨用内置字幕样式，开箱就是样片的效果 */
export async function createProject(
  name: string,
  o: Actor & { styles?: boolean; aspect?: AspectName },
) {
  const dir = resolveProjectDir(name);
  let p = emptyProject();
  if (o.styles !== false) {
    p.styles = { ...BUILTIN_STYLES };
    const captionStyle = p.styles["caption-word-yellow"];
    if (captionStyle)
      p.styles["caption-word-yellow"] = {
        ...captionStyle,
        layout: { ...captionStyle.layout, maxWidth: 840 },
      };
    const cap = p.tracks.find((t) => t.kind === "caption");
    if (cap && cap.kind === "caption") cap.style = "caption-word-yellow";
  }
  // 横屏工程：和切换画幅同一套换算，样式按横屏摆好再写进去
  if (o.aspect) p = { ...applyOps(p, planAspect(p, o.aspect).ops).project, revision: 0 };
  await initProject(dir, p, { source: o.source, actor: o.actor });
  return { ok: true as const, project: dir, revision: 0 };
}

export async function importAsset(
  dir: string,
  file: string,
  o: Actor & {
    id?: string;
    baseRevision?: number;
    proxy?: boolean;
    /** 主轨还空着时把这段视频整段放上主轨（按账号设置的倍速）；false = 只导入素材 */
    main?: boolean;
    onLog?: (s: string) => void;
  },
) {
  const p = await loadProject(dir);
  const r = await importMedia(dir, resolve(file), {
    proxy: o.proxy ?? true,
    fps: p.canvas.fps,
    onLog: o.onLog,
  });
  const taken = new Set([
    ...Object.keys(p.assets),
    ...p.tracks.flatMap((t) => [t.id, ...t.items.map((i) => i.id)]),
  ]);
  const fresh = (prefix: string) => {
    let n = 1;
    while (taken.has(`${prefix}${n}`)) n++;
    taken.add(`${prefix}${n}`);
    return `${prefix}${n}`;
  };
  const id = o.id ?? fresh("a");
  const main = p.tracks.find((t) => t.kind === "video" && t.main);
  const durationMs = r.asset.probe?.durationMs ?? 0;
  const toMain =
    o.main !== false &&
    r.asset.kind === "video" &&
    durationMs > 0 &&
    main &&
    main.items.length === 0;
  const layout = toMain ? await getLayout().catch(() => null) : null;
  const speed = layout?.speed ?? 1;
  const trimEdges = layout?.trimEdges ?? false;
  const clip = toMain ? fresh("c") : undefined;
  const res = await applyToProject(dir, {
    ops: [
      { op: "asset.add", id, asset: r.asset },
      ...(toMain && main && clip
        ? [
            {
              op: "item.add" as const,
              track: main.id,
              item: {
                id: clip,
                type: "clip",
                asset: id,
                inMs: 0,
                outMs: durationMs,
                speed,
              },
            },
          ]
        : []),
    ],
    baseRevision: o.baseRevision ?? p.revision,
    source: o.source,
    actor: o.actor,
    ...templateOpts,
  });
  const trimmed =
    clip && trimEdges
      ? await removeSilenceProject(dir, {
          edgesOnly: true,
          baseRevision: res.revision,
          source: o.source,
          actor: o.actor,
          onLog: o.onLog,
        })
      : null;
  return {
    ...res,
    ...(trimmed ? { revision: trimmed.revision, edgeTrim: trimmed } : {}),
    asset: id,
    // 主轨原来是空的：整段放上了主轨，倍速按账号设置
    ...(clip ? { mainClip: clip, speed } : {}),
    probe: r.probe,
    created: r.created,
    ...(r.subtitleCheck
      ? {
          subtitleCheck: r.subtitleCheck,
          checkHint: "看一眼 subtitleCheck 图片：原片如果已经烧录了字幕，新字幕会和它重影",
        }
      : {}),
  };
}

/** 按主轨视频素材的音频静音段剪停顿，不需要字幕轨或识音模型。 */
export async function removeSilenceProject(
  dir: string,
  o: Actor & {
    minPauseMs?: number;
    keepMs?: number;
    /** 只剪开头和结尾的空白，句中停顿保留 */
    edgesOnly?: boolean;
    baseRevision?: number;
    onLog?: (s: string) => void;
  },
) {
  const minPauseMs = o.minPauseMs ?? 400;
  // 头尾留得比句中停顿多：用户自己剪的片子开口前、说完后各留大约 0.3 秒（样片实测），尾音不会被切掉
  const keepMs = o.keepMs ?? (o.edgesOnly ? 300 : 120);
  if (!Number.isInteger(minPauseMs) || minPauseMs <= 0)
    throw new MwError("USAGE", "minPauseMs 必须是正整数");
  if (!Number.isInteger(keepMs) || keepMs < 0) throw new MwError("USAGE", "keepMs 必须是非负整数");

  const project = await loadProject(dir);
  const main = project.tracks.find((track) => track.kind === "video" && track.main);
  if (!main || main.kind !== "video") throw new MwError("NOT_FOUND", "工程里没有主轨");
  if (main.locked) {
    throw new MwError("TRACK_LOCKED", `轨道「${main.name ?? main.id}」已锁定`, {
      hint: "先解锁主轨，再剪停顿",
    });
  }

  const assetIds = [...new Set(main.items.filter(isMainClip).map((clip) => clip.asset))];
  const reports: {
    asset: string;
    path: string;
    status: "analyzed" | "no-audio";
    silences: number;
    ranges: { startMs: number; endMs: number }[];
  }[] = [];
  const ops: Extract<Op, { op: "cut.removeSilence" }>[] = [];
  for (const assetId of assetIds) {
    const asset = project.assets[assetId];
    if (!asset) continue;
    const file = resolve(dir, asset.path);
    const probe = asset.probe?.hasAudio === undefined ? await probeMedia(file) : null;
    const hasAudio = asset.probe?.hasAudio ?? probe?.hasAudio ?? false;
    if (!hasAudio) {
      reports.push({ asset: assetId, path: file, status: "no-audio", silences: 0, ranges: [] });
      continue;
    }
    o.onLog?.(`分析静音：${file}`);
    const sampleRate = 8000;
    const samples = await decodeAudioSamples(file, sampleRate);
    const found = detectSilence(samples, sampleRate, { minPauseMs });
    const totalMs = (samples.length / sampleRate) * 1000;
    const silences = o.edgesOnly ? edgeSilences(found, totalMs) : found;
    // 剪头尾时不剪进字幕：第一句出现之前、最后一句消失之后才剪
    const caps = project.tracks
      .flatMap((t) => (t.kind === "caption" ? t.items : []))
      .filter((c) => c.asset === assetId);
    const firstCap = Math.min(...caps.map((c) => c.startMs));
    const lastCap = Math.max(...caps.map((c) => c.endMs));
    const candidateRanges = o.edgesOnly
      ? edgeCutRanges(silences, totalMs, keepMs).map((r) =>
          r.startMs === 0
            ? { ...r, endMs: Math.min(r.endMs, firstCap) }
            : { ...r, startMs: Math.max(r.startMs, lastCap) },
        )
      : protectCaptionSpeechRanges(silenceCutRanges(silences, keepMs, totalMs), caps);
    const ranges = extendSilentTail(candidateRanges, totalMs, asset.probe?.durationMs, caps)
      .map((range) => ({
        startMs: Math.max(0, Math.ceil(range.startMs)),
        endMs: Math.floor(range.endMs),
      }))
      // 避开发音后可能剩下几毫秒的碎片，剪了听不出区别，只会多出剪辑点
      .filter((range) => range.endMs - range.startMs >= MIN_CUT_MS);
    reports.push({
      asset: assetId,
      path: file,
      status: "analyzed",
      silences: silences.length,
      ranges,
    });
    if (ranges.length > 0)
      ops.push({ op: "cut.removeSilence", asset: assetId, ranges, minPauseMs, keepMs });
  }

  if (ops.length === 0) {
    return {
      ok: true as const,
      revision: project.revision,
      changed: [] as string[],
      minPauseMs,
      keepMs,
      assets: reports,
      removedPauseCount: 0,
      removedMs: 0,
      remainingMainClips: main.items.filter(isMainClip).map((item) => ({
        id: item.id,
        asset: item.asset,
        inMs: item.inMs,
        outMs: item.outMs,
      })),
    };
  }
  const result = await applyToProject(dir, {
    ops,
    baseRevision: o.baseRevision ?? project.revision,
    source: o.source,
    actor: o.actor,
    ...templateOpts,
  });
  const updated = await loadProject(dir);
  const updatedMain = updated.tracks.find((track) => track.kind === "video" && track.main);
  const remainingMainClips =
    updatedMain?.kind === "video"
      ? updatedMain.items
          .filter(isMainClip)
          .map((item) => ({ id: item.id, asset: item.asset, inMs: item.inMs, outMs: item.outMs }))
      : [];
  return {
    ...result,
    minPauseMs,
    keepMs,
    assets: reports,
    removedPauseCount: ops.reduce((sum, op) => sum + op.ranges.length, 0),
    removedMs: ops.reduce(
      (sum, op) => sum + op.ranges.reduce((total, range) => total + range.endMs - range.startMs, 0),
      0,
    ),
    remainingMainClips,
  };
}

/**
 * 接上片尾：不给文件时用默认片尾（mw outro-default）。同一个文件已经导入过就直接用那个素材，
 * 否则先导入（素材 ID 优先用 outro）。fadeMs 不写时用默认片尾的设置，0 = 硬切
 */
export async function attachOutro(
  dir: string,
  o: Actor & { file?: string; fadeMs?: number; onLog?: (s: string) => void },
) {
  const def = o.file === undefined ? await getDefaultOutro() : null;
  if (o.file === undefined && !def) {
    throw new MwError("NOT_FOUND", "还没有设置默认片尾", {
      hint: "用 mw outro-default <视频文件> 设置一个，或者直接给出片尾文件",
    });
  }
  const file = resolve(o.file ?? def?.file ?? "");
  let p = await loadProject(dir);
  let asset = Object.entries(p.assets).find(([, a]) => resolve(dir, a.path) === file)?.[0];
  if (!asset) {
    const r = await importAsset(dir, file, {
      ...(p.assets.outro ? {} : { id: "outro" }),
      main: false,
      source: o.source,
      actor: o.actor,
      onLog: o.onLog,
    });
    asset = r.asset;
    p = await loadProject(dir);
  }
  const transitionIn =
    o.fadeMs === undefined
      ? def
        ? def.transitionIn
        : { type: "fade" as const, durationMs: 300 }
      : o.fadeMs > 0
        ? { type: "fade" as const, durationMs: o.fadeMs }
        : null;
  const res = await applyToProject(dir, {
    ops: [
      {
        op: "outro.set",
        outro: {
          asset,
          ...(transitionIn ? { transitionIn } : {}),
          ...(def ? { gainDb: def.gainDb } : {}),
        },
      },
    ],
    baseRevision: p.revision,
    source: o.source,
    actor: o.actor,
    ...templateOpts,
  });
  // outro.set 不改任何条目，changed 里写上片尾素材，免得看起来什么都没改（素材是新导入时版本号会加 2）
  return {
    ...res,
    changed: [...new Set([asset, ...res.changed])],
    outro: asset,
    file,
    usedDefault: def !== null,
  };
}

export async function removeOutro(dir: string, o: Actor) {
  const p = await loadProject(dir);
  return applyToProject(dir, {
    ops: [{ op: "outro.remove" }],
    baseRevision: p.revision,
    source: o.source,
    actor: o.actor,
    ...templateOpts,
  });
}

/** 质检（docs/decisions/0007）：字号、安全区、字幕行数、遮挡、挡脸。都是警告，不阻止导出 */
export async function lintDir(dir: string, snapshot?: Layout) {
  const p = await loadProject(dir);
  const faces: Record<string, NonNullable<Awaited<ReturnType<typeof readFaces>>>> = {};
  for (const [id, a] of Object.entries(p.assets)) {
    const f = a.cache?.faces ? await readFaces(join(dir, a.cache.faces)) : null;
    if (f) faces[id] = f;
  }
  const styles = { ...builtinStyles(p.canvas), ...p.styles };
  const uses = new Map<string, { styleId: string; style: TextStyle; elements: string[] }>();
  const use = (styleId: string, element: string) => {
    const style = styles[styleId];
    if (!style) return;
    const current = uses.get(styleId) ?? { styleId, style, elements: [] };
    current.elements.push(element);
    uses.set(styleId, current);
  };
  for (const track of p.tracks) {
    for (const item of track.items) {
      const itemStyle = "style" in item ? item.style : undefined;
      const trackStyle = "style" in track ? track.style : undefined;
      if (track.kind === "caption") {
        use(itemStyle ?? trackStyle ?? "caption-word-yellow", item.id);
      } else if ("template" in item) {
        use(
          itemStyle ??
            trackStyle ??
            TEMPLATES[item.template]?.meta.defaultStyle ??
            "title-bar-yellow",
          item.id,
        );
      }
    }
  }
  const fontWarnings = fontWarningsForStyles([...uses.values()], await getFontCatalog());
  const issues = [
    ...lintProject(p, {
      styles,
      faces,
      layout: snapshot ?? (await getLayout().catch(() => null)),
      overlayBounds: (o, style) => overlayBounds(o, style, p.canvas.width, p.canvas.height),
      overlayStyle: (t) => TEMPLATES[t]?.meta.defaultStyle,
    }),
    ...fontWarnings.map((warning) => ({
      code: warning.code,
      id: warning.elements[0] ?? `font-${warning.requested}`,
      atMs: 0,
      message: `${warning.message}（基于估算字宽，以预览和导出为准）`,
    })),
  ];
  const videos = Object.entries(p.assets).filter(([, a]) => a.kind === "video");
  return {
    ok: true as const,
    revision: p.revision,
    issues,
    // 没有人脸数据的视频素材：挡脸检查没有覆盖到
    noFaceData: videos.filter(([id]) => !faces[id]).map(([id]) => id),
    fontWarnings,
  };
}

/** 给还没有人脸数据的视频素材补做检测（只在 macOS 上可用） */
export async function facesProject(dir: string, o: Actor & { onLog?: (s: string) => void }) {
  const p = await loadProject(dir);
  const media = projectFiles(dir).media;
  const ops: Op[] = [];
  const skipped: { asset: string; reason: string }[] = [];
  for (const [id, a] of Object.entries(p.assets)) {
    if (a.kind !== "video") continue;
    if (a.cache?.faces) {
      skipped.push({ asset: id, reason: "已有人脸数据" });
      continue;
    }
    o.onLog?.(`检测人脸：${id}`);
    const track = await detectFaces(a.cache?.proxy ? join(dir, a.cache.proxy) : a.path, media);
    if (!track) {
      skipped.push({ asset: id, reason: "未检测到人脸" });
      continue;
    }
    const file = join(media, `${a.fingerprint ?? id}.faces.json`);
    await mkdir(media, { recursive: true });
    await writeFile(file, JSON.stringify(track));
    ops.push({ op: "asset.cache", id, set: { faces: relative(dir, file) } });
  }
  if (ops.length === 0) return { ok: true as const, revision: p.revision, detected: [], skipped };
  const r = await applyToProject(dir, {
    ops,
    baseRevision: p.revision,
    source: o.source,
    actor: o.actor,
    ...templateOpts,
  });
  return { ...r, detected: ops.map((x) => (x as { id: string }).id), skipped };
}

/**
 * 按账号版式摆人物（阶段 F，docs/decisions/0025）：按人脸检测结果算主轨片段的缩放和位置，让人脸框落在版式的 face 上。
 * 同一个素材的片段用同一套取景（剪辑点前后人物不跳），有关键帧的片段不动（列在 skipped 里）。
 * 还没有人脸数据时先做检测。
 */
export async function frameProject(
  dir: string,
  o: Actor & {
    face?: LayoutFace;
    baseRevision?: number;
    dryRun?: boolean;
    onLog?: (s: string) => void;
  },
) {
  const target = o.face ?? (await getLayout())?.face ?? null;
  if (!target) {
    throw new MwError("NOT_FOUND", "账号版式里还没有人脸位置", {
      hint: "用 mw layout --file <json> 设置 face（人脸框的中心 x、上沿 y、下沿 y，占画面比例）",
    });
  }
  let p = await loadProject(dir);
  if (o.baseRevision !== undefined && o.baseRevision !== p.revision) {
    throw new MwError("CONFLICT", `工程已经是第 ${p.revision} 版，不是 ${o.baseRevision}`, {
      hint: "重新 inspect 再来",
    });
  }
  const clipsOf = () =>
    ((p.tracks.find((t) => t.kind === "video" && t.main)?.items ?? []) as MainClip[]).filter(
      (c) => c.type === "clip" && p.assets[c.asset]?.kind === "video",
    );
  if (clipsOf().some((c) => !p.assets[c.asset]?.cache?.faces)) {
    await facesProject(dir, { source: o.source, actor: o.actor, onLog: o.onLog });
    p = await loadProject(dir);
  }
  const groups = new Map<
    string,
    { asset: string; crop: MainClip["crop"]; rotationDeg: number; clips: MainClip[] }
  >();
  for (const c of clipsOf()) {
    const key = `${c.asset}:${JSON.stringify(c.crop ?? null)}`;
    const group = groups.get(key) ?? { asset: c.asset, crop: c.crop, rotationDeg: 0, clips: [] };
    group.rotationDeg = Math.max(group.rotationDeg, Math.abs(c.transform?.rotation ?? 0));
    group.clips.push(c);
    groups.set(key, group);
  }
  const faceCache = new Map<string, Awaited<ReturnType<typeof readFaces>>>();
  const ops: Op[] = [];
  const plans: (FramePlan & { asset: string; clips: string[] })[] = [];
  const skipped: { id: string; reason: string }[] = [];
  for (const { asset: assetId, crop, rotationDeg, clips } of groups.values()) {
    const a = p.assets[assetId];
    let faces = faceCache.get(assetId);
    if (faces === undefined) {
      faces = a?.cache?.faces ? await readFaces(join(dir, a.cache.faces)) : null;
      faceCache.set(assetId, faces);
    }
    const box = faces
      ? typicalFace(
          faces,
          clips.map((c) => ({ fromMs: c.inMs, toMs: c.outMs })),
          crop,
        )
      : null;
    const sw = a?.probe?.width;
    const sh = a?.probe?.height;
    if (!box || !sw || !sh) {
      for (const c of clips)
        skipped.push({
          id: c.id,
          reason: box ? "素材没有尺寸信息" : crop ? "裁切区域内没有检测到人脸" : "没有检测到人脸",
        });
      continue;
    }
    const plan = planFrame(
      box,
      croppedSize({ width: sw, height: sh }, crop),
      p.canvas,
      target,
      rotationDeg,
    );
    const moved: string[] = [];
    for (const c of clips) {
      if (c.keyframes.length > 0) {
        skipped.push({ id: c.id, reason: "有关键帧，没动" });
        continue;
      }
      ops.push({
        op: "item.update",
        id: c.id,
        set: { transform: { ...c.transform, ...plan.transform } },
      });
      moved.push(c.id);
    }
    plans.push({ asset: assetId, clips: moved, ...plan });
  }
  if (ops.length === 0) {
    return { ok: true as const, revision: p.revision, target, plans, skipped, changed: [] };
  }
  const r = await applyToProject(dir, {
    ops,
    baseRevision: p.revision,
    source: o.source,
    actor: o.actor,
    dryRun: Boolean(o.dryRun),
    ...templateOpts,
  });
  return { ...r, target, plans, skipped };
}

/**
 * 切换画幅 9:16 ⇄ 16:9（docs/decisions/0030）：画布、样式、元素位置、关键帧、主轨裁切一次提交，撤销也是一次。
 * 编辑器里的参考线跟着按比例挪（editor.json 不经过 revision，撤销时不会挪回去）
 */
export async function aspectProject(
  dir: string,
  target: AspectName,
  o: Actor & { baseRevision?: number; dryRun?: boolean },
) {
  const p = await loadProject(dir);
  const plan = planAspect(p, target);
  const mainTrack = p.tracks.find((track) => track.kind === "video" && track.main);
  const mainClips = mainTrack?.kind === "video" ? mainTrack.items.filter(isMainClip) : [];
  const fitWarnings = [...new Set(mainClips.map((clip) => clip.asset))].flatMap((asset) => {
    const probe = p.assets[asset]?.probe;
    if (!probe?.width || !probe.height) return [];
    const ratio = probe.width / probe.height;
    const targetRatio = plan.size.width / plan.size.height;
    return target === "16:9" && ratio < targetRatio * 0.7
      ? [
          {
            asset,
            message: "竖屏素材切到横屏会出现两侧留黑；重新取景可能裁切过近，请预览检查",
          },
        ]
      : [];
  });
  if (plan.ops.length === 0) {
    return {
      ok: true as const,
      revision: p.revision,
      size: plan.size,
      skipped: [],
      changed: [],
      fitWarnings,
    };
  }
  const r = await applyToProject(dir, {
    ops: plan.ops,
    baseRevision: o.baseRevision ?? p.revision,
    source: o.source,
    actor: o.actor,
    dryRun: Boolean(o.dryRun),
    ...templateOpts,
  });
  if (!o.dryRun) {
    const editor = await loadEditor(dir);
    const from = { width: p.canvas.width, height: p.canvas.height };
    editor.guides.items = scaleGuides(editor.guides.items, from, plan.size);
    await saveEditor(dir, editor);
  }
  return { ...r, size: plan.size, skipped: plan.skipped, fitWarnings };
}

/**
 * 恢复剪辑点（docs/decisions/0016）：主轨片段 clip 前面剪掉的源时间接回来；
 * 落在这段时间里、随删句一起删掉的字幕从历史里找回（连逐字时间、高亮），放回原来的轨道。
 * 一次提交，撤销也是一次。
 */
export async function restoreCut(
  dir: string,
  clip: string,
  o: Actor & { baseRevision?: number; dryRun?: boolean },
) {
  const p = await loadProject(dir);
  const main = p.tracks.find((t) => t.kind === "video" && t.main);
  const items = (main?.items ?? []) as MainClip[];
  const k = items.findIndex((i) => i.id === clip);
  const cur = items[k];
  const prev = items[k - 1];
  if (!cur || !prev || cur.type !== "clip" || prev.type !== "clip" || prev.asset !== cur.asset) {
    throw new MwError("INVALID_OP", `「${clip}」前面不是剪辑点，没有可以恢复的内容`);
  }
  const asset = cur.asset;
  const [from, to] = [prev.outMs, cur.inMs];

  // 从新到旧翻历史，找这段源时间里现在已经不在的字幕；同一句取最新的版本
  const present = new Set(p.tracks.flatMap((t) => t.items.map((i) => i.id)));
  const found = new Map<string, { track: string; caption: Caption }>();
  for (const rev of (await listHistory(dir)).reverse()) {
    if (rev >= p.revision) continue;
    const old = await readHistory(dir, rev).catch(() => null);
    for (const t of old?.tracks ?? []) {
      if (t.kind !== "caption") continue;
      for (const c of t.items) {
        if (c.asset !== asset || c.endMs <= from || c.startMs >= to) continue;
        if (present.has(c.id) || found.has(c.id)) continue;
        found.set(c.id, { track: t.id, caption: c });
      }
    }
  }
  // 放回时不能和现有字幕重叠（比如后来又合并、改过时间）；重叠的不放回，告诉调用方
  const skipped: string[] = [];
  const captionOps: Op[] = [];
  const restored: string[] = [];
  for (const { track, caption } of [...found.values()].sort(
    (a, b) => a.caption.startMs - b.caption.startMs,
  )) {
    const t = p.tracks.find((x) => x.id === track);
    if (!t || t.kind !== "caption") continue;
    // 字幕可能已经合并，旧 ID 已不存在但文字仍在现有字幕里；不重复恢复，也不列成 skipped。
    const alreadyRepresented = t.items.some(
      (c) =>
        c.asset === asset &&
        c.startMs < caption.endMs &&
        c.endMs > caption.startMs &&
        caption.text.length > 0 &&
        c.text.includes(caption.text),
    );
    if (alreadyRepresented) continue;
    const clash = t.items.some(
      (c) => c.asset === asset && c.startMs < caption.endMs && c.endMs > caption.startMs,
    );
    if (clash) {
      skipped.push(caption.id);
      continue;
    }
    const index = t.items.filter((c) => "startMs" in c && c.startMs < caption.startMs).length;
    captionOps.push({ op: "item.add", track, item: caption, index });
    restored.push(caption.id);
  }
  // item.add 的 index 是插入时的位置：按开始时间从后往前插，前面的位置不受影响
  captionOps.reverse();

  const r = await applyToProject(dir, {
    ops: [{ op: "cut.restore", clip }, ...captionOps],
    baseRevision: o.baseRevision ?? p.revision,
    source: o.source,
    actor: o.actor,
    dryRun: Boolean(o.dryRun),
    ...templateOpts,
  });
  return {
    ...r,
    restoredMs: [from, to],
    captions: restored,
    skipped,
  };
}

/** 识音对齐，作为一次 caption.update 提交；匹配率低的句子列在 check 里让人检查 */
export async function alignProject(
  dir: string,
  o: Actor & {
    ids?: string[];
    baseRevision?: number;
    dryRun?: boolean;
    onLog?: (s: string) => void;
  },
) {
  const p = await loadProject(dir);
  const { ops, report } = await alignCaptions(dir, p, { ids: o.ids, onLog: o.onLog });
  const r = await applyToProject(dir, {
    ops,
    baseRevision: o.baseRevision ?? p.revision,
    source: o.source,
    actor: o.actor,
    dryRun: Boolean(o.dryRun),
    ...templateOpts,
  });
  return {
    ...r,
    aligned: report.length,
    check: report.filter((x) => x.match < 0.8),
    // 真正开口比字幕早、开始时间往前挪过的句子
    moved: report.filter((x) => x.startMovedMs > 0).map((x) => ({ id: x.id, ms: x.startMovedMs })),
    // 念完比字幕结束早、结束时间收回过的句子：之后 cut.removePauses 才找得到句间停顿
    trimmed: report.filter((x) => x.endMovedMs > 0).map((x) => ({ id: x.id, ms: x.endMovedMs })),
  };
}

/**
 * 从原片识音出字幕（阶段 F，docs/decisions/0025）：识音 → 有文稿时按文稿校字 → 按标点、停顿、词边界断成一行一句，
 * 带逐字时间写进字幕轨（默认清空原有字幕）。文稿存一份在工程目录的 script.txt，之后可以不再给。
 * 对不上的地方（漏读、多读、改口）在 diffs 里列出来，给用户确认，不自己改。
 */
export async function transcribeProject(
  dir: string,
  o: Actor & {
    asset?: string;
    script?: string;
    track?: string;
    maxChars?: number;
    scriptLines?: boolean;
    scriptLinesHeard?: boolean;
    keepShortExtras?: boolean;
    scriptTitle?: string;
    layoutCaptionMaxChars?: number;
    mode?: "replace" | "append";
    baseRevision?: number;
    dryRun?: boolean;
    onLog?: (s: string) => void;
  },
) {
  const p = await loadProject(dir);
  const main = p.tracks.find((t) => t.kind === "video" && t.main);
  const firstClip = ((main?.items ?? []) as MainClip[]).find((c) => c.type === "clip");
  const assetId = o.asset ?? (firstClip?.type === "clip" ? firstClip.asset : undefined);
  if (!assetId) {
    throw new MwError("NOT_FOUND", "主轨上没有视频", {
      hint: "先导入原片放到主轨，或者用 --asset 指定素材",
    });
  }
  const a = p.assets[assetId];
  if (!a) throw new MwError("REF_MISSING", `素材「${assetId}」不存在`);
  if (a.kind !== "video" && a.kind !== "audio")
    throw new MwError("USAGE", `素材「${assetId}」不是音视频`);
  const capTrack = p.tracks.find((t) => t.kind === "caption" && (!o.track || t.id === o.track));
  if (!capTrack || capTrack.kind !== "caption")
    throw new MwError("NOT_FOUND", o.track ? `没有字幕轨道「${o.track}」` : "工程里没有字幕轨道");
  const track = capTrack.id;
  // 一条最多几个字：账号设置了就照用（长的折成两行），没设置按字幕样式一行放得下的字数，每条只占一行；
  // 都不超过样式允许的行数
  const styleId = capTrack.style ?? "caption-word-yellow";
  const capStyle = p.styles[styleId] ?? builtinStyles(p.canvas)[styleId];
  const perLine = capStyle ? charsPerLine(capStyle) : 14;
  const fit = capStyle ? perLine * capStyle.layout.maxLines : 28;
  const wanted =
    o.layoutCaptionMaxChars ?? (await getLayout().catch(() => null))?.captionMaxChars ?? perLine;
  const maxChars = Math.min(o.maxChars ?? wanted, fit, 16);

  const scriptFile = join(dir, "script.txt");
  const script = o.script ?? (await readFile(scriptFile, "utf8").catch(() => undefined));
  const file = a.cache?.mez ? join(dir, a.cache.mez) : a.path;
  const { heard, regions, text, lastTokenEndMs } = await transcribeFile(resolve(dir, file), {
    onLog: o.onLog,
  });
  let spoken = heard;
  let diffs: ScriptDiff[] = [];
  const normalized = script?.trim() ? normalizeScript(script) : null;
  if (normalized?.text.trim()) {
    ({ spoken, diffs } = alignScript(normalized.text, heard));
  }
  if ((o.scriptLines || o.scriptLinesHeard) && !script?.trim())
    throw new MwError("USAGE", "逐行模式需要文稿");
  const reconciled = o.scriptLinesHeard
    ? scriptLinesWithExtras(script as string, o.scriptTitle ?? "", heard, {
        keepShortExtras: o.keepShortExtras,
      })
    : null;
  const lines = reconciled
    ? reconciled.lines
    : o.scriptLines
      ? scriptLines(script as string, spoken)
      : segmentLines(spoken, regions, { maxChars });
  if (lines.length === 0) throw new MwError("MEDIA", "没有识别出说话的声音", { path: a.path });
  const r = await applyToProject(dir, {
    ops: [
      {
        op: "caption.add",
        track,
        mode: o.mode ?? "replace",
        items: lines.map(({ split: _s, ...l }) => ({ asset: assetId, ...l, highlights: [] })),
      },
    ],
    baseRevision: o.baseRevision ?? p.revision,
    source: o.source,
    actor: o.actor,
    dryRun: Boolean(o.dryRun),
    ...templateOpts,
  });
  if (o.script?.trim() && !o.dryRun) await writeFile(scriptFile, o.script);
  return {
    ...r,
    asset: assetId,
    captions: lines.length,
    maxChars,
    usedScript: Boolean(normalized?.text.trim()),
    heard: text,
    ...(lastTokenEndMs === undefined ? {} : { lastTokenEndMs }),
    ...(reconciled
      ? {
          extras: reconciled.extras,
          ignored: reconciled.ignored,
          missingLines: reconciled.missingLines,
          ...(o.keepShortExtras
            ? {
                spokenAdditions: reconciled.spokenAdditions,
                droppedFillers: reconciled.droppedFillers,
              }
            : {}),
        }
      : {}),
    // fixed 是识音认错、已经按文稿改的字；missing / extra 要用户看一下（漏读、多读、改口）
    diffs,
    check: diffs.filter((d) => d.kind !== "fixed"),
    // 一句话太长切成了几行：切点按词边界估的，读一遍，不顺就用 caption.split / caption.merge 调
    splitLines: lines.filter((l) => l.split).map((l) => l.text),
  };
}

export type InspectView = "all" | "tracks" | "captions" | "assets" | "styles" | "timeline";

export async function inspectProject(dir: string, view: InspectView = "all"): Promise<unknown> {
  const p = await loadProject(dir);
  switch (view) {
    case "timeline":
      return compile(p);
    case "tracks":
      return p.tracks.map((t) => ({
        id: t.id,
        name: t.name,
        kind: t.kind,
        main: t.kind === "video" ? t.main : undefined,
        locked: t.locked,
        hidden: t.hidden,
        muted: t.muted,
        items: t.items.length,
      }));
    case "captions":
      return p.tracks
        .filter((t) => t.kind === "caption")
        .map((t) => ({ track: t.id, items: t.items }));
    case "assets":
      return p.assets;
    case "styles":
      return p.styles;
    default:
      return p;
  }
}

export function templatesInfo(): unknown {
  return Object.values(TEMPLATES).map((t) => ({
    ...t.meta,
    props: z.toJSONSchema(t.schema, { io: "input" }),
  }));
}

/** 直接校验 project.json 原文（不经过加载时的解析），能看到全部错误 */
export async function validateDir(dir: string) {
  const raw = JSON.parse(await readFile(projectFiles(dir).project, "utf8"));
  const v = validate(raw, templateOpts);
  return { ok: v.ok, errors: v.errors, warnings: v.warnings };
}

export type PreviewOptions = {
  /** 毫秒，或者条目 ID（取它显示时间的 80% 处） */
  at?: string;
  frame?: number;
  /** 均匀截 n 帧拼成网格图 */
  sheet?: number;
  /** 叠加视频号安全区 */
  safeArea?: boolean;
  guides?: boolean;
  out?: string;
  onLog?: (s: string) => void;
};

export async function previewProject(dir: string, o: PreviewOptions) {
  const p = await loadProject(dir);
  const tl = compile(p);
  const stills = projectFiles(dir).stills;
  let frames: number[];
  if (o.sheet !== undefined) {
    const n = o.sheet > 0 ? o.sheet : 12;
    frames = Array.from({ length: n }, (_, i) => Math.round(((i + 0.5) * tl.durationInFrames) / n));
  } else if (o.frame !== undefined) {
    frames = [Number(o.frame)];
  } else if (o.at !== undefined) {
    frames = [frameAt(tl, String(o.at))];
  } else {
    throw new MwError("USAGE", "需要 at、frame 或 sheet 之一");
  }
  const tmp = join(stills, `tmp-${process.pid}-${Date.now()}`);
  let fontWarnings: FontWarning[] = [];
  const pngs = await renderStills(dir, p, frames, tmp, o.onLog, (warnings) => {
    fontWarnings = warnings;
  });
  const editor = await loadEditor(dir);
  // 预览只叠加当前工程的构图参考线，旧版账号参考线不再使用。
  const overlays = overlayFilters(tl, {
    safeArea: Boolean(o.safeArea),
    guides: o.guides ? editor.guides.items : [],
  });
  const outFile =
    o.out !== undefined
      ? resolve(o.out)
      : join(
          stills,
          o.sheet !== undefined
            ? `sheet-r${p.revision}.png`
            : `frame-${frames[0]}-r${p.revision}.png`,
        );
  await mkdir(dirname(outFile), { recursive: true });
  try {
    if (frames.length === 1) {
      await ffmpeg(["-i", pngs[0] ?? "", ...(overlays ? ["-vf", overlays] : []), outFile]);
    } else {
      const cols = 4;
      const rows = Math.ceil(frames.length / cols);
      const vf = [overlays, "scale=270:-1", `tile=${cols}x${rows}:padding=6:color=white`]
        .filter(Boolean)
        .join(",");
      // 网格图：把截图按顺序链接成 1.png、2.png……
      await Promise.all(pngs.map((png, i) => symlink(png, join(tmp, `${i + 1}.png`))));
      await ffmpeg([
        ...["-framerate", "1", "-start_number", "1", "-pattern_type", "sequence"],
        ...["-i", join(tmp, "%d.png"), "-vf", vf, "-frames:v", "1", outFile],
      ]);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
  return {
    ok: true as const,
    revision: p.revision,
    file: outFile,
    frames: frames.map((f) => ({ frame: f, ms: Math.round((f * 1000) / tl.fps) })),
    warnings: tl.warnings,
    fontWarnings,
  };
}

export type ExportOptions = {
  snapshot?: Project;
  out?: string;
  concurrency?: number;
  x264Preset?: RenderOptions["x264Preset"];
  onLog?: (s: string) => void;
  onProgress?: (p: { progress: number; renderedFrames: number }) => void;
};

export async function exportProject(dir: string, o: ExportOptions = {}) {
  const p = o.snapshot ?? (await loadProject(dir));
  const v = validate(p, templateOpts);
  if (!v.ok) throw new MwError("VALIDATION", "工程校验没有通过，不能导出", { issues: v.errors });
  const file = o.out
    ? resolve(o.out)
    : join(projectFiles(dir).renders, `${basename(dir, ".mwproj")}-r${p.revision}.mp4`);
  const t0 = Date.now();
  const r = await exportVideo(dir, p, {
    out: file,
    concurrency: o.concurrency,
    x264Preset: o.x264Preset,
    onLog: o.onLog,
    onProgress: o.onProgress,
  });
  return {
    ok: true as const,
    revision: p.revision,
    file: r.out,
    frames: r.frames,
    /** 成片时长 */
    durationMs: Math.round((r.frames / p.canvas.fps) * 1000),
    /** 渲染用了多久（不是成片时长） */
    renderSeconds: (Date.now() - t0) / 1000,
    warnings: v.warnings,
    fontWarnings: r.fontWarnings,
  };
}

export async function coverProject(
  dir: string,
  o: { out?: string; onLog?: (s: string) => void } = {},
) {
  const p = await loadProject(dir);
  const view = coverView(p);
  const atMs = p.cover?.atMs ?? 1000;
  const timeline = compile(view);
  const durationMs = frameToMs(timeline.mainEndFrame, timeline.fps);
  if (atMs >= durationMs) {
    throw new MwError("TIME_RANGE", `封面时间 ${atMs}ms 超出主轨时长 ${durationMs}ms`, {
      path: "cover.atMs",
      hint: "请选择主轨结束前的时间并重新导出封面",
    });
  }
  const frame = msToFrame(atMs, view.canvas.fps);
  const file = o.out
    ? resolve(o.out)
    : join(projectFiles(dir).renders, `${basename(dir, ".mwproj")}-cover-r${p.revision}.png`);
  const tmp = join(projectFiles(dir).stills, `cover-${process.pid}-${Date.now()}`);
  try {
    const [png] = await renderStills(dir, view, [frame], tmp, o.onLog);
    await mkdir(dirname(file), { recursive: true });
    await ffmpeg(["-i", png ?? "", file]);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
  return { ok: true as const, revision: p.revision, file, frame };
}

/** 审片批注：默认只列还没处理的 */
export async function commentsInfo(dir: string, o: { all?: boolean } = {}) {
  const [p, r] = await Promise.all([loadProject(dir), loadReview(dir)]);
  const comments = o.all ? r.comments : r.comments.filter((c) => c.status === "open");
  return {
    ok: true as const,
    revision: p.revision,
    open: r.comments.filter((c) => c.status === "open").length,
    comments,
  };
}

/** 给 AI 的说明：规则、操作和样式的 JSON Schema、模板、动画预设 */
export function guideInfo() {
  return {
    formatVersion: PROJECT_FORMAT_VERSION,
    rules: [
      "先 inspect 拿到 revision，再 apply 并带上这个 baseRevision；CONFLICT 时重新 inspect",
      "一批操作要么全部生效，要么全部不生效；锁定的轨道（locked）不能修改，会返回 TRACK_LOCKED",
      "时间单位一律是整数毫秒。字幕绑定素材源时间；叠加层优先用 at: { caption: <字幕ID> } 锚定",
      "提交后用 validate、preview（sheet）自查，只修一轮；修的时候不要改动已经确定的时长",
      "字段名拼错会返回 UNKNOWN_FIELD，不会被悄悄忽略；item.update 的 set 里写 null 表示去掉这个字段（比如去掉转场 transitionIn: null）",
      "逐字节奏默认用剪映的前快后慢（stagger: { fraction: 0.75 } + inSlot），不看语音；要严格跟着念的速度出字时改用 spread 并跑 align，改了字幕文字后需要重新 align",
      "加标题、卡片之前先列方案（哪句话 → 加什么画面 → 用哪个模板 → 什么时间），给用户确认后再 apply；人已经写明了标题文字、要求直接出片时照用，不用再停下来问",
      "import 视频时主轨空着会自动整段放上主轨（倍速按账号设置，开启 trimEdges 时自动裁掉前后空白，返回 mainClip），接着就能 transcribe",
      "只有原片（或原片 + 文稿）时用 transcribe 出字幕（不需要 SRT、不用再 align）：人给了文稿就传 script，字以文稿为准；返回的 check（漏读 / 多读 / 改口）列给人确认，不要自己改；一条字幕最多 16 字，账号 captionMaxChars 可设更小；字幕按框宽自然换行，不改字号",
      "transcribe 返回的 splitLines 是一句话太长被切开的地方，读一遍，断在词中间或不顺时用 caption.reflow 一步改：{ ids: [相邻几句的 ID], lines: [新的几行] }，字要和原来一样（标点可以不同），逐字时间跟着字走；行尾的顿号、逗号去掉",
      "人没说要剪停顿时只剪开头结尾的空白：remove-silence 加 edgesOnly（mw remove-silence --edges），句中停顿是说话节奏，保留；头尾各留 300ms，不会剪进字幕",
      "人要求剪句间停顿时用 remove-silence：按音频静音找，不依赖识音模型；有字幕时会避开发音范围。可调 minPauseMs（默认 400）和 keepMs（默认 120，静音两端各保留）。明确要按字幕空隙剪时才先 align 再用 cut.removePauses（minGapMs: 150、keepMs: 40）",
      "删句（cut.removeCaptions）之前先跑 align：它会把字幕开始时间挪到真正开口的地方，否则下一句的第一个字可能被剪掉一半",
      "剪错了用 uncut 恢复那一刀（片段 ID 是剪辑点后面那段），字幕会从历史里找回；不要整体 undo，会把后面的修改一起撤掉",
      "粗剪时在主轨片段的 cutBefore 写上前面剪掉的是什么（口误、重复、停顿，16 字以内），审片台会标在时间线上",
      "按内容分好章节（chapters.set，每章锚到开头那句字幕，标题 12 字以内），审片台的属性页显示章节目录",
      "需要在说到某个词时出现的元素，用 at: { caption: <字幕ID>, char: <第几个字> } 锚定，而不是估算毫秒",
      "开始工作前先看 comments：人在审片台上留的批注（带时间点和条目 ID），逐条处理后用 resolve 标记并写明改了什么；不打算改的也 resolve，在 note 里说明原因",
      "批注没有说清目标结果时（例如只说‘错了一个字’或‘挪开’），先给出修改方案或询问用户；不要猜着替换文字，也不要把‘挪开’理解成删除",
      "用户说「等我批注」或手头没活时，在后台跑 mw comments <工程> --wait：审片台上一有新批注就返回，处理完再挂上继续等",
      "样式模板库：先用 styles（list）看有哪些现成样式，用 use 复制进工程再引用；用户说「存成模板」「以后都用这个」时用 save 存进库，写一句 description 说明适合什么内容",
      "文字装饰（格式 v5）：gradient 竖直渐变、glow 发光；highlight.underline 给关键词画下划线，highlight.activeBox 给正在念的字 / 词垫色块（跟着 animation.unit），highlight.gradient / glow 只作用于高亮的字。改完用 preview 截两三帧看效果",
      "转场（主轨片段的 transitionIn）只用在换话题、开场、接片尾，大部分剪辑点硬切；slide 是新画面盖住旧画面，push 是新画面推走旧画面，direction 是画面往哪边走；主轨转场不占时间、声音硬切（前一段停在最后一帧和后一段过渡），不会叠音",
      "画中画：非主轨视频轨道（没有就 track.add 一条 kind: video）上放 FloatClip，transform 定中心点和缩放（素材按比例完整放进画布再缩放）；空镜、录屏写 gainDb: -60 静音；滑动入场不写方向时从最近的画面边缘滑进来",
      '画面裁切（v8）：主轨片段、画中画和图片都可用 item.update 设置素材源归一化区域，例如 {op:"item.update",id:"c1",set:{crop:{x:0.1,y:0.15,width:0.8,height:0.7}}}；x/y 是左上角，范围和宽高都在 0–1 内，crop:null 恢复完整画面。裁切先于 contain 和 transform；省略 crop 保持旧画面不变',
      "图片和画中画可以加循环动画 animLoop（v6）：只有 breathe（呼吸），durationMs 是周期，默认 2400、intensity 2（±6%，±3% 看不出来）；一条视频里别多处同时呼吸",
      "关键帧（keyframe.set，atMs 相对元素开始）：元素有关键帧后 transform 不再起作用，以关键帧为准；推近 1.5–2.5 秒、幅度 10–20%（4 秒以上显得拖）",
      "卡片：先看 templates 的 useFor / sizes / example 选模板；卡片必须写 size（v7）：small 金句 / 数字 / 人名 / 提示，half 要点 / 截图 / 长金句（主画面自动上移），full 只给整段原文（盖住标题条）；有卡时字幕自动隐藏；按内容需要才用，30 秒左右的短视频默认不加（没有值得停下来看的数字、清单、金句时建议人不加），加的话 30 秒 0–2 张、60 秒不超过 4 张；字数守住 schema 的上限",
      "主轨倍速默认用账号设置（mw layout 的 speed，用户习惯 1.1 倍整体加速）：import 自动放上主轨时已经用了；自己加的主轨片段要 item.update speed；人另有要求时听人的",
      "人物位置一律用 frame（按账号版式的人脸位置摆放），不要自己估 transform；clamped 为 true 时告诉人脸会偏大或偏一点；看效果用 preview 截图",
      "「第 N 个观点」按章节定位：开场之后的第 N 章（没分章先 chapters.set），卡片锚在亮出观点的那句字幕上，内容只从这一章的字幕里提炼",
      "片尾：人说接上默认片尾时用 outro（不给 file 用默认片尾，默认叠化 300ms，fadeMs: 0 硬切）；没设置默认片尾会报 NOT_FOUND，请人用 mw outro-default <视频文件> 设置",
      "封面：先在未剪静音的时间线上用 cover.update 写 atMs（1 秒以后、表情好的一帧）和 title: { template, style, props }；atMs 是时间线时间，主轨有倍速时用原片时间除以倍速换算（例如 1.1 倍速下取原片 33.5 秒，atMs 约 30455 ms）。设置后先运行 lint，确认没有 COVER_OUT_OF_RANGE，再运行 cover 导出，之后再剪静音；剪后时间线会变化，需要重新导出时重新选择有效时间。封面只有主画面和封面标题",
      "封面标题用文案第一行原文，不改写、不提炼、不增减字，只去掉句末标点；手动硬换行成两行，断在语义边界（状语/介词短语｜谓语、动词｜宾语），取靠近中间的边界，不拆词、不拆带「的」的名词短语，两行字数相同也可以；文字很短（≤6 字）且没有合适断点时保持一行。例如「不要在评论区咨询对敲换汇」→「不要在评论区 / 咨询对敲换汇」",
      "顶部标题同样用文案第一行原文，遵守封面标题的断行规则",
      "封面位置：横条在人物下方，top 1068、height 360、color #000000A8；文字水平居中 x=540、垂直中心 y=1248（横条中心）；两行 120 号字完整落在横条内；人脸框下边缘必须小于 1048，横条不能压到人脸",
      "运行顺序：mw faces 必须先于 mw frame；faces 失败或没有检测到人脸时要报告，不要静默跳过",
      "封面导出后用 cover.update set:null 清掉工程里的封面配置，否则最终 lint 可能残留 COVER_OUT_OF_RANGE",
      "倾斜校正：rotation 单位为度，图像 y 轴向下，正角表示右端更低；负角表示逆时针旋转画面来校正。校正后 scale 不得低于 s_min = cos(θ) + max(H/W, W/H) × |sin(θ)| + 0.004（θ 用弧度计算）；mw frame 会保证这一点",
      "提交后跑 lint：字太小、出安全区、字幕放不下、互相遮挡、挡脸、人物偏离账号版式（FACE_OFF_LAYOUT → 跑 frame）；level 为 hint 的只是提示，有账号版式时以版式为准；导入新视频时看一眼 subtitleCheck，原片已有字幕会重影",
    ],
    coverReferenceStyle: {
      font: {
        family: "Songti SC",
        fallback: ["Source Han Serif SC"],
        weight: 900,
        size: 120,
        letterSpacing: 0,
        lineHeight: 1.2,
      },
      fill: "#FFDF00",
      gradient: null,
      glow: null,
      stroke: {
        color: "#000000",
        width: 6,
      },
      shadow: null,
      box: null,
      layout: {
        x: 540,
        y: 1248,
        anchor: "center",
        maxWidth: 1040,
        maxLines: 2,
        align: "center",
      },
      highlight: null,
      timing: {
        leadMs: 0,
        tailMs: 0,
        handoff: "cut",
      },
      animation: {
        in: null,
        unit: "line",
        stagger: "spread",
        inSlot: null,
        out: null,
        loop: null,
      },
    },
    ops: z.toJSONSchema(Op, { io: "input" }),
    textStyle: z.toJSONSchema(TextStyle, { io: "input" }),
    animationPresets: AnimPresetName.options,
    templates: Object.values(TEMPLATES).map((t) => t.meta),
    builtinStyles: Object.keys(BUILTIN_STYLES),
    safeArea: { portrait: SAFE_AREA, landscape: SAFE_AREA_LANDSCAPE },
  };
}

function frameAt(tl: ResolvedTimeline, at: string): number {
  if (/^\d+$/.test(at)) return msToFrame(Number(at), tl.fps);
  const items = [...tl.videos, ...tl.images, ...tl.captions, ...tl.overlays];
  const hit = items.find((i) => i.id === at);
  if (!hit)
    throw new MwError("USAGE", `找不到「${at}」：at 需要毫秒数，或者片段 / 字幕 / 叠加层的 ID`);
  // 取显示时间的 80% 处：逐字出现的字幕这时已经出全
  return hit.from + Math.floor(hit.durationInFrames * 0.8);
}

function overlayFilters(
  tl: ResolvedTimeline,
  o: { safeArea: boolean; guides: { axis: "h" | "v"; pos: number }[] },
): string {
  const f: string[] = [];
  if (o.safeArea) {
    const s = safeAreaFor(tl.width, tl.height);
    const w = tl.width - s.left - s.right;
    const h = tl.height - s.top - s.bottom;
    f.push(`drawbox=x=${s.left}:y=${s.top}:w=${w}:h=${h}:color=red@0.8:t=4`);
  }
  for (const g of o.guides) {
    f.push(
      g.axis === "h"
        ? `drawbox=x=0:y=${g.pos - 1}:w=${tl.width}:h=2:color=cyan@0.9:t=fill`
        : `drawbox=x=${g.pos - 1}:y=0:w=2:h=${tl.height}:color=cyan@0.9:t=fill`,
    );
  }
  return f.join(",");
}

async function ffmpeg(args: string[]): Promise<void> {
  const bin = process.env.MW_FFMPEG ?? "ffmpeg";
  try {
    await run(bin, ["-v", "error", "-y", ...args]);
  } catch (e) {
    throw new MwError("MEDIA", "ffmpeg 处理截图失败", {
      hint: String((e as Error).message).slice(0, 500),
    });
  }
}
