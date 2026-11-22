import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, open, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { checkDeliveryFiles, deliveryName } from "../core/daily-checks";
import { parseDailyBlocks } from "../core/daily-script";
import { exportDaily, runDaily } from "./daily";
import { isReviewableDailyRun, readDailyProject, readDailyRun } from "./daily-runs";
import { loadDailyTemplate } from "./daily-template";
import { mwHome } from "./paths";

export async function dailyInputs() {
  const template = await loadDailyTemplate(join(mwHome(), "library"));
  return template.inputs?.folder ?? join(homedir(), "Desktop", "原片");
}
export async function recentDailyRun(date: string, purpose?: "open" | "export") {
  if (!/^\d{8}$/.test(date)) throw new Error("日期必须为八位数字");
  const root = join(mwHome(), "runs");
  const dirs = await readdir(root, { withFileTypes: true }).catch(() => []);
  const candidates = (
    await Promise.all(
      dirs
        .filter((d) => d.isDirectory() && d.name.startsWith(`${date}-`))
        .map(async (d) => {
          const path = join(root, d.name);
          try {
            const record = await readDailyRun(path);
            if (record.runId !== d.name || record.date !== date) return null;
            return { path, record };
          } catch {
            return null;
          }
        }),
    )
  )
    .filter((x) => x !== null)
    .sort((a, b) => b.record.runId.localeCompare(a.record.runId));
  if (!purpose) return candidates[0] ?? null;
  for (const candidate of candidates) {
    if (!isReviewableDailyRun(candidate.record)) continue;
    const run = await readDailyProject(root, candidate.record.runId);
    if (!run || !isReviewableDailyRun(run.record)) continue;
    if (purpose === "export") {
      const cover = await stat(join(run.path, "cover.jpg")).catch(() => null);
      if (!cover?.isFile()) continue;
    }
    return run;
  }
  return null;
}
export async function listDaily() {
  const folder = await dailyInputs(),
    blocks = parseDailyBlocks(await readFile(join(folder, "文案.txt"), "utf8"));
  return Promise.all(
    blocks.map(async (b) => {
      const run = await recentDailyRun(b.date);
      const name = deliveryName(b.date, b.titleLines);
      const files = await readdir(join(folder, name), { withFileTypes: true }).catch(() => []);
      const delivered =
        files.every((file) => file.isFile()) &&
        checkDeliveryFiles(
          name,
          files.map((file) => file.name),
        );
      return {
        date: b.date,
        titleLines: b.titleLines,
        videoExists: existsSync(join(folder, `${b.date}.mp4`)),
        status: run?.record.status ?? (delivered ? "已交付" : "待生成"),
        delivered,
        runDir: run?.path ?? null,
      };
    }),
  );
}
export async function generateDaily(
  dates: string[],
  options: {
    video?: string;
    script?: string;
    coverAt?: number;
    export?: boolean;
    deliverRoot?: string;
  },
) {
  if (dates.length !== 1 && (options.video || options.script))
    throw new Error("--video 和 --script 只能用于单个日期");
  const folder = await dailyInputs(),
    results = [];
  for (const date of dates) {
    try {
      results.push({
        ...(await runDaily({
          date,
          videoPath: resolve(options.video ?? join(folder, `${date}.mp4`)),
          scriptPath: resolve(options.script ?? join(folder, "文案.txt")),
          coverAt: options.coverAt,
          export: options.export,
          deliverRoot: options.deliverRoot,
        })),
        date,
      });
    } catch (e) {
      results.push({ ok: false as const, date, message: String(e) });
    }
  }
  return results;
}
export async function exportDailyByDate(
  dateOrPath: string,
  options: { replace?: boolean; deliverRoot?: string },
) {
  const byDate = /^\d{8}$/.test(dateOrPath);
  const run = byDate ? await recentDailyRun(dateOrPath, "export") : null;
  if (byDate && !run) throw new Error(`找不到 ${dateOrPath} 可导出的工程和封面`);
  return exportDaily(run?.path ?? resolve(dateOrPath), options);
}
export async function openDaily(date: string) {
  const run = await recentDailyRun(date, "open");
  if (!run || typeof run.record.projectDir !== "string") throw new Error(`找不到 ${date} 的工程`);
  const root = join(mwHome(), "runs"),
    pidFile = join(root, "daily-server.json");
  await mkdir(root, { recursive: true });
  if (existsSync(pidFile)) {
    const previous = JSON.parse(await readFile(pidFile, "utf8")) as {
      pid: number;
      project: string;
      allProjects?: boolean;
    };
    let command = "";
    try {
      command = execFileSync("ps", ["-p", String(previous.pid), "-o", "command="], {
        encoding: "utf8",
      });
    } catch {}
    if (
      command.includes("bin/mw.mjs serve") &&
      command.includes("--port 5170") &&
      previous.allProjects
    ) {
      try {
        const response = await fetch(
          `http://127.0.0.1:5170/api/project?project=${encodeURIComponent(run.record.runId)}`,
        );
        if (response.ok)
          return {
            url: `http://127.0.0.1:5170/?project=${encodeURIComponent(run.record.runId)}`,
            pid: previous.pid,
            projectDir: run.record.projectDir,
          };
      } catch {}
    }
    if (
      command.includes("bin/mw.mjs serve") &&
      command.includes(previous.project) &&
      command.includes("--port 5170")
    )
      process.kill(previous.pid, "SIGTERM");
  }
  const busy = async () =>
    new Promise<boolean>((done) => {
      const socket = createConnection({ host: "127.0.0.1", port: 5170 });
      socket.once("connect", () => {
        socket.destroy();
        done(true);
      });
      socket.once("error", () => done(false));
    });
  for (let i = 0; i < 20 && (await busy()); i++) await new Promise((r) => setTimeout(r, 100));
  if (await busy()) throw new Error("5170 端口已被其他服务占用；没有停止该服务");
  const log = await open(join(root, `daily-server-${Date.now()}.log`), "a");
  const repo = resolve(import.meta.dirname, "../..");
  const child = spawn(process.execPath, [join(repo, "bin/mw.mjs"), "serve", "--port", "5170"], {
    detached: true,
    stdio: ["ignore", log.fd, log.fd],
    cwd: process.cwd(),
  });
  child.unref();
  await log.close();
  if (!child.pid) throw new Error("无法启动工作台");
  await writeFile(
    pidFile,
    JSON.stringify({ pid: child.pid, project: run.record.projectDir, allProjects: true }),
  );
  for (let i = 0; i < 50; i++) {
    try {
      process.kill(child.pid, 0);
      const res = await fetch("http://127.0.0.1:5170/");
      if (res.ok)
        return {
          url: `http://127.0.0.1:5170/?project=${encodeURIComponent(run.record.runId)}`,
          pid: child.pid,
          projectDir: run.record.projectDir,
        };
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`工作台未能在 5170 启动，请检查 ${root} 的日志`);
}

export async function dailyDeliveryTarget(workDir: string) {
  const record = await readDailyRun(workDir);
  const root = process.env.MW_DAILY_DELIVER_ROOT ?? join(homedir(), "Desktop", "原片");
  const name = deliveryName(record.date, record.titleLines as [string, string]);
  const target = join(root, name);
  return { exists: existsSync(target), target };
}
