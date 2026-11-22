import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_DAILY_TEMPLATE } from "../core/daily-template";
import { dailyInputs, generateDaily, listDaily, recentDailyRun } from "./daily-cli";
import { writeDailyRun } from "./daily-runs";
import { initProject } from "./store";

afterEach(() => vi.unstubAllEnvs());
it("默认目录、日期状态和最近运行", async () => {
  const root = await mkdtemp(join(tmpdir(), "mw-cli-")),
    folder = join(root, "inputs"),
    lib = join(root, "library"),
    runs = join(root, "runs");
  await mkdir(folder);
  await mkdir(lib);
  await mkdir(runs);
  await writeFile(
    join(lib, "daily-template.json"),
    JSON.stringify({ ...DEFAULT_DAILY_TEMPLATE, inputs: { folder } }),
  );
  await writeFile(
    join(folder, "文案.txt"),
    "- [ ] 20261118｜\n【一行\n二行】\n正文\n- [ ] 20261117｜\n【甲\n乙】\n正文",
  );
  await writeFile(join(folder, "20261118.mp4"), "");
  for (const n of ["20261118-01", "20261118-02"]) {
    await mkdir(join(runs, n));
    await writeFile(
      join(runs, n, "run.json"),
      JSON.stringify({ date: "20261118", runId: n, status: "待审", steps: [] }),
    );
  }
  for (const name of ["20261118-一行二行", "20261117-甲乙"]) {
    await mkdir(join(folder, name));
    for (const ext of ["mp4", "srt", "jpg"])
      await writeFile(join(folder, name, `${name}.${ext}`), "");
  }
  vi.stubEnv("MW_HOME", root);
  expect(await dailyInputs()).toBe(folder);
  expect((await recentDailyRun("20261118"))?.record.runId).toBe("20261118-02");
  expect(await listDaily()).toMatchObject([
    { date: "20261118", videoExists: true, status: "待审", delivered: true },
    { date: "20261117", status: "已交付", delivered: true },
  ]);
  await expect(generateDaily(["20261118", "20261119"], { video: "/override" })).rejects.toThrow(
    /单个日期/,
  );
});

it("按日期打开和导出会跳过失败、未完成或缺少必要文件的运行", async () => {
  const home = await mkdtemp(join(tmpdir(), "mw-daily-select-"));
  vi.stubEnv("MW_HOME", home);
  try {
    const date = "20261118";
    for (const [index, status] of (["待审", "待审", "运行中", "失败"] as const).entries()) {
      const runId = `${date}-0${index + 1}`;
      const runDir = join(home, "runs", runId);
      const projectDir = join(runDir, "project.mwproj");
      if (status === "失败") await mkdir(runDir, { recursive: true });
      else await initProject(projectDir);
      await writeDailyRun(runDir, {
        date,
        runId,
        projectDir,
        status,
        steps: [],
      });
      if (index === 0) await writeFile(join(runDir, "cover.jpg"), "封面测试");
    }
    expect((await recentDailyRun(date))?.record.runId).toBe(`${date}-04`);
    expect((await recentDailyRun(date, "open"))?.record.runId).toBe(`${date}-02`);
    expect((await recentDailyRun(date, "export"))?.record.runId).toBe(`${date}-01`);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
