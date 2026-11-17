import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runDaily } from "./daily";
import { ensureDailyTemplate } from "./daily-template";

const script = "- [ ] 20261117｜\n【标题第一行\n标题第二行】\n正文内容";
afterEach(() => vi.unstubAllEnvs());
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "mw-daily-preflight-"));
  const library = join(root, "library");
  await mkdir(library);
  const video = join(root, "video.mp4");
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=black:s=32x64:r=30",
    "-frames:v",
    "2",
    "-c:v",
    "libx264",
    video,
  ]);
  vi.stubEnv("MW_HOME", root);
  vi.stubEnv("MW_MODELS_DIR", join(root, "models"));
  vi.stubEnv("MW_FONTS_DIR", join(root, "fonts"));
  return { root, library, video };
}
it("日期缺失和重复都在预检失败", async () => {
  const x = await fixture();
  for (const input of ["- [ ] 20261118｜\n【第一行\n第二行】\n正文", `${script}\n${script}`]) {
    const result = await runDaily({ date: "20261117", videoPath: x.video, scriptText: input });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.stage).toBe("预检");
  }
});
it("缺少模板、片尾和模型时明确拒绝", async () => {
  const x = await fixture();
  let r = await runDaily({ date: "20261117", videoPath: x.video, scriptText: script });
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.message).toContain("daily-template.json");
  await ensureDailyTemplate(x.library);
  await writeFile(join(x.library, "layout.json"), "{}");
  r = await runDaily({ date: "20261117", videoPath: x.video, scriptText: script });
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.message).toContain("outro.json");
  await writeFile(join(x.library, "outro.json"), JSON.stringify({ file: x.video, savedAt: "" }));
  r = await runDaily({ date: "20261117", videoPath: x.video, scriptText: script });
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.message).toContain("模型");
});
it("预检故障注入返回阶段信息且不进入导出", async () => {
  const x = await fixture();
  const r = await runDaily({
    date: "20261117",
    videoPath: x.video,
    scriptText: script,
    export: true,
    deps: {
      beforeStage: () => {
        throw new Error("注入失败");
      },
    },
  });
  expect(r.ok).toBe(false);
  if (!r.ok) {
    expect(r.stage).toBe("预检");
    expect(r.message).toContain("注入失败");
  }
});
it("模型就绪但字体缺失时在耗时步骤前失败", async () => {
  const x = await fixture();
  await ensureDailyTemplate(x.library);
  await writeFile(join(x.library, "layout.json"), "{}");
  await writeFile(join(x.library, "outro.json"), JSON.stringify({ file: x.video, savedAt: "" }));
  const model = join(x.root, "models", "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17");
  await mkdir(model, { recursive: true });
  await writeFile(join(model, "model.int8.onnx"), "");
  await writeFile(join(model, "tokens.txt"), "");
  const r = await runDaily({ date: "20261117", videoPath: x.video, scriptText: script });
  expect(r.ok).toBe(false);
  if (!r.ok) {
    expect(r.stage).toBe("预检");
    expect(r.message).toContain("字体");
  }
});
it("片尾转场截断字幕时报告被截时长", async () => {
  const { clippedByOutro } = await import("./daily");
  const { compile } = await import("../core/compile");
  const { Project } = await import("../core/schema");
  const p = Project.parse({
    version: 9,
    revision: 0,
    canvas: { fps: 30 },
    assets: {
      a: { kind: "video", path: "/a", probe: { durationMs: 16667 } },
      o: { kind: "video", path: "/o", probe: { durationMs: 1333 } },
    },
    tracks: [
      {
        id: "main",
        kind: "video",
        main: true,
        items: [{ id: "clip", type: "clip", asset: "a", inMs: 0, outMs: 16667 }],
      },
      {
        id: "cap",
        kind: "caption",
        items: [{ id: "s", asset: "a", startMs: 16000, endMs: 16667, text: "末尾字幕" }],
      },
    ],
    outro: { asset: "o", transitionIn: { type: "fade", durationMs: 300 } },
  });
  expect(clippedByOutro(compile(p))).toEqual([
    { code: "CAPTION_CLIPPED_BY_OUTRO", id: "s", clippedMs: 300 },
  ]);
});
