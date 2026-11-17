import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { applyToProject, initProject, loadProject } from "./store";

const state = vi.hoisted(() => ({ file: "", fail: false, stale: false }));
vi.mock("./actions", () => ({
  exportProject: async (_dir: string, o: { out: string }) => {
    if (state.fail) throw new Error("模拟渲染失败");
    await copyFile(state.file, o.out);
    if (state.stale) {
      const p = await loadProject(_dir);
      await applyToProject(_dir, {
        baseRevision: p.revision,
        source: "cli",
        actor: "test",
        ops: [{ op: "theme.update", set: { accent: "#FFFFFF" } }],
      });
    }
    return { revision: 1, frames: 30 };
  },
}));

import { exportDeliverables, publishDelivery } from "./daily-delivery";

let fixture: string;
beforeAll(async () => {
  const root = await mkdtemp(join(tmpdir(), "mw-delivery-fixture-"));
  fixture = join(root, "video.mp4");
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=black:s=1080x1920:r=30",
    "-f",
    "lavfi",
    "-i",
    "anullsrc=r=48000:cl=stereo",
    "-frames:v",
    "30",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-t",
    "1",
    fixture,
  ]);
  state.file = fixture;
}, 30000);
async function setup(text = "有效字幕") {
  const root = await mkdtemp(join(tmpdir(), "mw-delivery-test-"));
  const dir = join(root, "project.mwproj"),
    dest = join(root, "deliver"),
    runs = join(root, "run");
  await mkdir(dest);
  await mkdir(runs);
  await initProject(dir);
  const p = await loadProject(dir);
  await applyToProject(dir, {
    baseRevision: p.revision,
    source: "cli",
    actor: "test",
    ops: [
      {
        op: "asset.add",
        id: "a",
        asset: { kind: "video", path: fixture, probe: { durationMs: 1000 } },
      },
      {
        op: "item.add",
        track: "main",
        item: { id: "c", type: "clip", asset: "a", inMs: 0, outMs: 1000 },
      },
      {
        op: "item.add",
        track: "captions",
        item: { id: "s", asset: "a", startMs: 0, endMs: 500, text },
      },
    ],
  });
  return {
    root,
    dir,
    dest,
    runs,
    opts: {
      projectDir: dir,
      runDir: runs,
      deliverRoot: dest,
      date: "20261117",
      titleLines: ["一", "二"] as [string, string],
      coverPng: join(root, "missing.png"),
    },
  };
}
describe("失败不发布", () => {
  it("SRT 生成失败", async () => {
    const x = await setup("错误，字幕");
    const r = await exportDeliverables(x.opts);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.stage).toBe("SRT");
    expect(await readdir(x.dest)).toEqual([]);
  });
  it("渲染失败", async () => {
    const x = await setup();
    state.fail = true;
    try {
      const r = await exportDeliverables(x.opts);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.stage).toBe("MP4 导出");
      expect(await readdir(x.dest)).toEqual([]);
    } finally {
      state.fail = false;
    }
  });
  it("JPG 转换失败", async () => {
    const x = await setup();
    const r = await exportDeliverables(x.opts);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.stage).toBe("JPG");
    expect(await readdir(x.dest)).toEqual([]);
  }, 30000);
  it("目标已存在默认不覆盖", async () => {
    const x = await setup();
    const target = join(x.dest, "20261117-一二");
    await mkdir(target);
    await writeFile(join(target, "sentinel"), "old");
    const r = await exportDeliverables(x.opts);
    expect(r.ok).toBe(false);
    expect(await readdir(target)).toEqual(["sentinel"]);
  });
});

it("替换时备份原目录，失败时恢复", async () => {
  const root = await mkdtemp(join(tmpdir(), "mw-delivery-publish-"));
  const target = join(root, "target"),
    staging = join(root, "staging"),
    backup = join(root, "backup");
  await mkdir(target);
  await mkdir(staging);
  await writeFile(join(target, "old"), "old");
  await writeFile(join(staging, "new"), "new");
  const failing: typeof rename = async (from, to) => {
    if (String(from) === staging) throw Object.assign(new Error("注入发布失败"), { code: "EXDEV" });
    return rename(from, to);
  };
  await expect(publishDelivery(staging, target, backup, failing)).rejects.toThrow(/注入/);
  expect(await readFile(join(target, "old"), "utf8")).toBe("old");
  await publishDelivery(staging, target, backup);
  expect(await readFile(join(backup, "old"), "utf8")).toBe("old");
  expect(await readFile(join(target, "new"), "utf8")).toBe("new");
});

it("渲染期间工程变更时仍发布并标记 stale", async () => {
  const x = await setup();
  const jpg = join(x.root, "cover.jpg");
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=red:s=1080x1920",
    "-frames:v",
    "1",
    jpg,
  ]);
  state.stale = true;
  try {
    const result = await exportDeliverables({ ...x.opts, coverJpg: jpg });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.stale).toBe(true);
      expect(result.revision).toBe(1);
      expect(result.files).toHaveLength(3);
    }
  } finally {
    state.stale = false;
  }
}, 30000);
