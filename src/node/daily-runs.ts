import { randomBytes } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { loadProject } from "./store";

export type DailyStep = {
  stage: string;
  startedAt: string;
  endedAt: string | null;
  status: "running" | "ok" | "failed";
};
export type DailyRunRecord = {
  runId: string;
  date: string;
  status: "运行中" | "待审" | "已导出" | "失败";
  steps: DailyStep[];
  [key: string]: unknown;
};

/** 目录创建使用排他方式，避免同一秒的并发运行互相覆盖。 */
export async function createDailyRun(
  runsRoot: string,
  date: string,
): Promise<{ runId: string; workDir: string }> {
  if (!/^\d{8}$/.test(date)) throw new Error("日期必须是八位数字");
  await mkdir(runsRoot, { recursive: true });
  for (let attempt = 0; attempt < 10; attempt++) {
    const now = new Date();
    const stamp = now
      .toISOString()
      .replace(/[-:]/g, "")
      .replace(/\.\d{3}Z$/, "Z");
    const runId = `${date}-${stamp}-${randomBytes(4).toString("hex")}`;
    const workDir = join(runsRoot, runId);
    try {
      await mkdir(workDir);
      return { runId, workDir };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error("无法生成唯一运行目录");
}

export async function writeDailyRun(workDir: string, record: DailyRunRecord): Promise<void> {
  await writeFile(join(workDir, "run.json"), `${JSON.stringify(record, null, 2)}\n`, "utf8");
}
export async function readDailyRun(workDir: string): Promise<DailyRunRecord> {
  return JSON.parse(await readFile(join(workDir, "run.json"), "utf8")) as DailyRunRecord;
}

export function isReviewableDailyRun(record: DailyRunRecord): boolean {
  return record.status === "待审" || record.status === "已导出";
}

export async function readDailyProject(runsRoot: string, id: string) {
  if (!/^\d{8}-[a-zA-Z0-9-]+$/.test(id)) return null;
  try {
    const path = join(await realpath(runsRoot), id);
    if ((await realpath(path)) !== path) return null;
    const record = await readDailyRun(path);
    if (
      record.runId !== id ||
      record.date !== id.slice(0, 8) ||
      typeof record.projectDir !== "string"
    )
      return null;
    const projectDir = await realpath(record.projectDir);
    const rel = relative(path, projectDir);
    if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return null;
    return { path, record, projectDir, project: await loadProject(projectDir) };
  } catch {
    return null;
  }
}
