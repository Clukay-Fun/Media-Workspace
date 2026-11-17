import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { initProject } from "../node/store";
import { listAvailableProjects, resolveAvailableProject } from "./projects";

let root: string;

afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

describe("工作台工程发现", () => {
  it("只列出 projects 根目录下可打开的真实 .mwproj 直接子目录", async () => {
    root = await mkdtemp(join(tmpdir(), "mw-project-list-"));
    const projects = join(root, "projects");
    const outside = join(root, "outside.mwproj");
    await mkdir(projects, { recursive: true });
    await initProject(join(projects, "alpha.mwproj"));
    await initProject(join(projects, "中文工程.mwproj"));
    await initProject(outside);
    await symlink(outside, join(projects, "escape.mwproj"));
    await mkdir(join(projects, "not-a-project.mwproj"));

    const list = await listAvailableProjects(projects);
    expect(list.map((project) => project.id)).toEqual(["中文工程", "alpha"]);
    expect(await resolveAvailableProject("alpha", projects)).toMatchObject({
      id: "alpha",
      dir: await realpath(join(projects, "alpha.mwproj")),
      revision: 0,
    });
    await expect(resolveAvailableProject("../outside", projects)).rejects.toThrow();
    await expect(resolveAvailableProject("escape", projects)).rejects.toThrow();
  });
});

it("每日工程只登记根目录中的最新运行并拒绝越界", async () => {
  const home = await mkdtemp(join(tmpdir(), "mw-daily-registry-"));
  const original = process.env.MW_HOME;
  process.env.MW_HOME = home;
  try {
    const runs = join(home, "runs");
    const projects = join(home, "projects");
    await mkdir(runs);
    await mkdir(projects);
    await initProject(join(projects, "ordinary.mwproj"));
    for (const id of ["20261118-01", "20261118-02"]) {
      const dir = join(runs, id);
      await mkdir(dir);
      const projectDir = join(dir, "project.mwproj");
      await initProject(projectDir);
      await (await import("node:fs/promises")).writeFile(
        join(dir, "run.json"),
        JSON.stringify({
          runId: id,
          date: "20261118",
          projectDir,
          titleLines: ["标题", "测试"],
          status: "待审",
        }),
      );
    }
    const escape = join(runs, "20261119-01");
    await mkdir(escape);
    await (await import("node:fs/promises")).writeFile(
      join(escape, "run.json"),
      JSON.stringify({
        runId: "20261119-01",
        date: "20261119",
        projectDir: join(projects, "ordinary.mwproj"),
      }),
    );
    const symlinkRun = join(runs, "20261120-01");
    await mkdir(symlinkRun);
    const linked = join(symlinkRun, "project.mwproj");
    await symlink(join(projects, "ordinary.mwproj"), linked);
    await (await import("node:fs/promises")).writeFile(
      join(symlinkRun, "run.json"),
      JSON.stringify({ runId: "20261120-01", date: "20261120", projectDir: linked }),
    );
    const all = await listAvailableProjects();
    expect(all.map((x) => x.id)).toContain("ordinary");
    expect(all.map((x) => x.id)).toContain("20261118-02");
    expect(all.map((x) => x.id)).not.toContain("20261118-01");
    expect(all.map((x) => x.id)).not.toContain("20261119-01");
    expect(all.map((x) => x.id)).not.toContain("20261120-01");
    await expect(resolveAvailableProject("../ordinary")).rejects.toThrow();
    await expect(resolveAvailableProject("20261118-01")).rejects.toThrow();
    await expect(resolveAvailableProject("unknown")).rejects.toThrow();
    expect((await resolveAvailableProject("ordinary")).id).toBe("ordinary");
  } finally {
    if (original === undefined) delete process.env.MW_HOME;
    else process.env.MW_HOME = original;
  }
});
