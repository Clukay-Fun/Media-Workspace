import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_DAILY_TEMPLATE } from "../core/daily-template";
import { dailyInputs, generateDaily, listDaily, recentDailyRun } from "./daily-cli";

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
