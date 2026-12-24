import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { assertSafeCoverProject } from "./daily-cover";

it("封面工程及缓存必须是 runs 内的真实目录", async () => {
  const root = await mkdtemp(join(tmpdir(), "mw-cover-path-"));
  const runs = join(root, "runs");
  const project = join(runs, "test.mwproj");
  await mkdir(join(project, "cache", "stills"), { recursive: true });
  await expect(assertSafeCoverProject(project, runs)).resolves.toBeUndefined();
  await expect(assertSafeCoverProject(root, runs)).rejects.toThrow(/不在 runs 内/);
  const linked = join(runs, "linked.mwproj");
  await mkdir(join(linked, "cache"), { recursive: true });
  await symlink(root, join(linked, "cache", "stills"));
  await expect(assertSafeCoverProject(linked, runs)).rejects.toThrow(/不是实际目录/);
});

import { execFileSync } from "node:child_process";
import { compile } from "../core/compile";
import { makeCoverFirstFrame } from "./daily-cover";
import { applyToProject, initProject, loadProject } from "./store";

const ownedRoots: string[] = [];
afterEach(async () => {
  for (const root of ownedRoots.splice(0)) await rm(root, { recursive: true, force: true });
});
it("一帧无音轨、幂等，且片尾重叠九帧", async () => {
  const root = await mkdtemp(join(tmpdir(), "t3-unit-"));
  ownedRoots.push(root);
  const dir = join(root, "test.mwproj");
  await initProject(dir);
  const png = join(root, "cover.png");
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=red:s=1080x1920",
    "-frames:v",
    "1",
    png,
  ]);
  for (const [name, frames] of [
    ["synthetic.mp4", "500"],
    ["end.mp4", "40"],
  ] as const) {
    execFileSync("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=blue:s=160x240:r=30",
      "-frames:v",
      frames,
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      join(root, name),
    ]);
  }
  const project = await loadProject(dir);
  await applyToProject(dir, {
    baseRevision: project.revision,
    source: "cli",
    actor: "test",
    ops: [
      {
        op: "asset.add",
        id: "mainasset",
        asset: { kind: "video", path: join(root, "synthetic.mp4"), probe: { durationMs: 16667 } },
      },
      {
        op: "asset.add",
        id: "endasset",
        asset: { kind: "video", path: join(root, "end.mp4"), probe: { durationMs: 1333 } },
      },
      {
        op: "item.add",
        track: "main",
        item: { id: "mainclip", type: "clip", asset: "mainasset", inMs: 0, outMs: 16667, speed: 1 },
      },
      {
        op: "item.add",
        track: "titles",
        item: {
          id: "title",
          template: "title-bar",
          at: { ms: 0 },
          durationMs: "toEnd",
          props: { lines: ["测试"] },
        },
      },
      {
        op: "outro.set",
        outro: { asset: "endasset", transitionIn: { type: "fade", durationMs: 300 }, gainDb: 0 },
      },
    ],
  });
  const first = await makeCoverFirstFrame(dir, png, root);
  expect(first.changed).toBe(true);
  if (first.changed)
    expect(first.probe?.streams).toEqual([{ codec_type: "video", nb_read_frames: "1" }]);
  const before = await loadProject(dir);
  const again = await makeCoverFirstFrame(dir, png, root);
  expect(again.changed).toBe(false);
  expect(await loadProject(dir)).toEqual(before);
  expect(compile(before).durationInFrames).toBe(532);
  expect(compile(before).overlays[0]?.from).toBe(1);
  const replacement = join(root, "replacement.png");
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=blue:s=1080x1920",
    "-frames:v",
    "1",
    replacement,
  ]);
  expect((await makeCoverFirstFrame(dir, replacement, root)).changed).toBe(true);
  const updated = await loadProject(dir);
  const main = updated.tracks.find((track) => track.kind === "video" && track.main);
  expect(main?.items.filter((item) => item.id === "intro-cover")).toHaveLength(1);
  expect(Object.keys(updated.assets).filter((id) => id.startsWith("cover-"))).toHaveLength(1);
}, 30000);
