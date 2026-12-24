import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { applyToProject, loadProject } from "./store";

const state = vi.hoisted(() => ({ exports: 0, replace: false as boolean | undefined }));
vi.mock("./asr", () => ({ hasAsrModel: () => true }));
vi.mock("./fonts", () => ({
  getFontCatalog: async () => ({}),
  resolveStyleFaces: (style: { font: { family: string } }) => ({
    warnings: [],
    faces: [{ id: style.font.family, path: "/fake-font" }],
  }),
}));
vi.mock("./daily-measure", () => ({
  dailyMeasureCandidates: (texts: string[]) => texts,
  measureDailyWidths: async (texts: string[]) => new Map(texts.map((t) => [t, [...t].length * 90])),
}));
vi.mock("./daily-delivery", () => ({
  exportDeliverables: async (options: { replaceExisting?: boolean }) => {
    state.exports++;
    state.replace = options.replaceExisting;
    return {
      ok: true,
      revision: 0,
      frames: 1,
      files: [],
      deliverDir: "/fake",
      checks: [],
      timings: { renderMs: 0, audioFitMs: 0, totalMs: 0 },
      stale: false,
    };
  },
}));
vi.mock("./daily-cover", () => ({
  candidateVideoDuration: (p: { videoDurationMs?: number; durationMs: number }) =>
    p.videoDurationMs ?? p.durationMs,
  candidateScores: async () => ({ candidates: [{ frame: 3, atMs: 100 }], recommended: 3 }),
  prepareDailyCover: async () => ({ fit: { size: 112 } }),
  coverPngToJpg: async () => {},
  makeCoverFirstFrame: async (dir: string) => {
    const p = await loadProject(dir);
    await applyToProject(dir, {
      baseRevision: p.revision,
      source: "cli",
      actor: "test",
      ops: [
        {
          op: "item.add",
          track: "main",
          index: 0,
          item: {
            id: "intro-cover",
            type: "clip",
            asset: "mainasset",
            inMs: 0,
            outMs: 33,
            speed: 1,
          },
        },
      ],
    });
  },
}));
vi.mock("./actions", () => ({
  importAsset: async (dir: string, file: string) => {
    const p = await loadProject(dir);
    await applyToProject(dir, {
      baseRevision: p.revision,
      source: "cli",
      actor: "test",
      ops: [
        {
          op: "asset.add",
          id: "mainasset",
          asset: { kind: "video", path: file, probe: { durationMs: 1000 } },
        },
      ],
    });
  },
  attachOutro: async (dir: string) => {
    const p = await loadProject(dir);
    await applyToProject(dir, {
      baseRevision: p.revision,
      source: "cli",
      actor: "test",
      ops: [{ op: "outro.set", outro: { asset: "mainasset", gainDb: 0 } }],
    });
  },
  removeSilenceProject: async () => ({}),
  lintDir: async () => ({ issues: [] }),
  transcribeProject: async () => {
    throw new Error("必须注入识音替身");
  },
}));

import { runDaily } from "./daily";
import { ensureDailyTemplate } from "./daily-template";

afterEach(() => vi.unstubAllEnvs());
async function setup() {
  const root = await mkdtemp(join(tmpdir(), "mw-daily-state-")),
    library = join(root, "library"),
    dest = join(root, "deliver");
  await mkdir(library);
  await mkdir(dest);
  const file = join(root, "video.mp4");
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=black:s=32x64:r=30",
    "-frames:v",
    "30",
    "-c:v",
    "libx264",
    file,
  ]);
  await writeFile(join(library, "layout.json"), "{}");
  await writeFile(join(library, "outro.json"), JSON.stringify({ file, savedAt: "" }));
  await ensureDailyTemplate(library);
  vi.stubEnv("MW_HOME", root);
  vi.stubEnv("MW_MODELS_DIR", join(root, "models"));
  return { root, file, dest };
}
const script = "- [ ] 20261117｜\n【标题第一行\n标题第二行】\n正文内容";
function fakeTranscribe(text = "正文内容") {
  return vi.fn(async (dir: string) => {
    const p = await loadProject(dir);
    await applyToProject(dir, {
      baseRevision: p.revision,
      source: "cli",
      actor: "test",
      ops: [
        {
          op: "caption.add",
          track: "captions",
          mode: "replace",
          items: [{ asset: "mainasset", startMs: 0, endMs: 500, text, highlights: [] }],
        },
      ],
    });
    return { speechEndMs: 500, extras: [], ignored: [], missingLines: [] };
  });
}
it("顺序状态机只识音一次并各插入一个片尾和首帧", async () => {
  const x = await setup();
  const paths = [
    x.file,
    join(x.root, "library/layout.json"),
    join(x.root, "library/outro.json"),
    join(x.root, "library/daily-template.json"),
  ];
  const digest = async () =>
    Promise.all(
      paths.map(async (p) =>
        createHash("sha256")
          .update(await readFile(p))
          .digest("hex"),
      ),
    );
  const before = await digest();
  const transcribe = fakeTranscribe();
  const result = await runDaily({
    date: "20261117",
    videoPath: x.file,
    scriptText: script,
    deps: { transcribe: transcribe as never },
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw Error(result.message);
  expect(await digest()).toEqual(before);
  expect(transcribe).toHaveBeenCalledTimes(1);
  expect(result.steps.map((s) => s.stage)).toEqual([
    "预检",
    "建工程",
    "标题",
    "识音",
    "封面",
    "裁头尾",
    "字幕",
    "片尾",
    "首帧",
    "校验",
  ]);
  expect(result.steps.every((s) => s.status === "ok" && s.endedAt)).toBe(true);
  const p = await loadProject(result.projectDir);
  const main = p.tracks.find((t) => t.kind === "video" && t.main);
  expect(main?.items.filter((i) => i.id === "intro-cover")).toHaveLength(1);
  expect(p.outro).not.toBeNull();
  expect(
    main?.kind === "video" && main.items.every((i) => i.type === "clip" && i.speed === 1),
  ).toBe(true);
});
it.each(["预检", "识音", "封面", "裁头尾", "字幕", "导出"])("%s 故障不发布", async (stage) => {
  const x = await setup();
  const result = await runDaily({
    date: "20261117",
    videoPath: x.file,
    scriptText: script,
    export: true,
    deliverRoot: x.dest,
    deps: {
      transcribe: fakeTranscribe() as never,
      beforeStage: (s) => {
        if (s === stage) throw Error("注入");
      },
    },
  });
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.stage).toBe(stage);
  expect(await readdir(x.dest)).toEqual([]);
});

it("分屏失败时保留原字幕并列入待处理", async () => {
  const x = await setup();
  const text = "supercalifragilistic";
  const result = await runDaily({
    date: "20261117",
    videoPath: x.file,
    scriptText: script,
    deps: { transcribe: fakeTranscribe(text) as never },
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw Error(result.message);
  expect(result.review.failures).toHaveLength(1);
  const p = await loadProject(result.projectDir),
    track = p.tracks.find((t) => t.kind === "caption");
  if (!track || track.kind !== "caption") throw Error("缺少字幕轨");
  expect(track.items.map((c) => c.text)).toEqual([text]);
});
it("导出后 run 记录保持已导出", async () => {
  const x = await setup();
  const result = await runDaily({
    date: "20261117",
    videoPath: x.file,
    scriptText: script,
    export: true,
    deliverRoot: x.dest,
    deps: { transcribe: fakeTranscribe() as never },
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw Error(result.message);
  const { readDailyRun } = await import("./daily-runs");
  const record = await readDailyRun(result.workDir);
  expect(record.status).toBe("已导出");
  expect(record.steps.at(-1)?.stage).toBe("导出");
});

it("已有 run 的替换标志交给交付层", async () => {
  const x = await setup();
  const result = await runDaily({
    date: "20261117",
    videoPath: x.file,
    scriptText: script,
    deps: { transcribe: fakeTranscribe() as never },
  });
  if (!result.ok) throw Error(result.message);
  const { exportDaily } = await import("./daily");
  await exportDaily(result.workDir, { deliverRoot: x.dest, replace: true });
  expect(state.replace).toBe(true);
});
it("补入口播报告与实际编译字幕的时间范围一致", async () => {
  const x = await setup();
  const transcribe = vi.fn(async (dir: string) => {
    const p = await loadProject(dir);
    await applyToProject(dir, {
      baseRevision: p.revision,
      source: "cli",
      actor: "test",
      ops: [
        {
          op: "caption.add",
          track: "captions",
          mode: "replace",
          items: [
            {
              asset: "mainasset",
              startMs: 100,
              endMs: 400,
              text: "前文",
              highlights: [],
              charStartMs: [100, 200],
            },
            {
              asset: "mainasset",
              startMs: 500,
              endMs: 800,
              text: "后文",
              highlights: [],
              charStartMs: [500, 600],
            },
          ],
        },
      ],
    });
    return {
      speechEndMs: 800,
      extras: [],
      ignored: [],
      missingLines: [],
      spokenAdditions: [{ text: "那", atMs: 450, charStartMs: [450] }],
    };
  });
  const result = await runDaily({
    date: "20261117",
    videoPath: x.file,
    scriptText: script,
    deps: { transcribe: transcribe as never },
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw Error(result.message);
  const a = result.review.spokenAdditions[0] as {
    timelineMs: number;
    captionNumber: number;
    captions: { number: number; startMs: number; endMs: number }[];
  };
  const matched = a.captions.find((c) => c.number === a.captionNumber);
  expect(matched).toBeDefined();
  expect(a.timelineMs).toBeGreaterThanOrEqual(matched!.startMs);
  expect(a.timelineMs).toBeLessThan(matched!.endMs);
});
