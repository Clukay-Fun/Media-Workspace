import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createDailyRun, readDailyRun, writeDailyRun } from "./daily-runs";

it("运行目录唯一并记录状态", async () => {
  const root = await mkdtemp(join(tmpdir(), "mw-daily-run-"));
  const [a, b] = await Promise.all([
    createDailyRun(root, "20261117"),
    createDailyRun(root, "20261117"),
  ]);
  expect(a.runId).not.toBe(b.runId);
  const record = { runId: a.runId, date: "20261117", status: "运行中" as const, steps: [] };
  await writeDailyRun(a.workDir, record);
  expect(await readDailyRun(a.workDir)).toEqual(record);
  await expect(createDailyRun(root, "../invalid")).rejects.toThrow();
});
