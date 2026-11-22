import { readdir, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { AvailableProject } from "../core/api";
import { MwError } from "../core/errors";
import { isReviewableDailyRun, readDailyProject } from "../node/daily-runs";
import { mwHome, projectsDir } from "../node/paths";
import { loadProject } from "../node/store";

export type ResolvedProject = AvailableProject & { dir: string; dailyRunDir?: string };

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function rootPath(root = projectsDir()): Promise<string | null> {
  try {
    return await realpath(root);
  } catch {
    return null;
  }
}

/** 普通工程只列出工程根目录的真实直属子目录。 */
async function listOrdinaryProjects(root: string): Promise<AvailableProject[]> {
  const resolvedRoot = await rootPath(root);
  const entries = resolvedRoot ? await readdir(resolvedRoot, { withFileTypes: true }) : [];
  const projects: AvailableProject[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.endsWith(".mwproj")) continue;
    if (!resolvedRoot) continue;
    const dir = join(resolvedRoot, entry.name);
    try {
      const resolvedDir = await realpath(dir);
      if (!isWithin(resolvedRoot, resolvedDir) || resolvedDir !== dir) continue;
      const project = await loadProject(dir);
      const name = basename(entry.name, ".mwproj");
      projects.push({ id: name, name, revision: project.revision });
    } catch {
      // A malformed or incomplete directory is not an openable project.
    }
  }
  return projects;
}

export async function listAvailableProjects(root = projectsDir()): Promise<AvailableProject[]> {
  const projects = await listOrdinaryProjects(root);
  if (root === projectsDir())
    projects.push(
      ...(await listDailyProjects()).map(({ dir: _dir, dailyRunDir: _run, ...item }) => item),
    );
  return projects.sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"));
}

export async function resolveAvailableProject(
  id: string,
  root = projectsDir(),
): Promise<ResolvedProject> {
  if (root === projectsDir()) {
    const daily = await resolveDailyProject(join(mwHome(), "runs"), id);
    if (daily) return daily;
  }
  const projects = await listOrdinaryProjects(root);
  const item = projects.find((project) => project.id === id);
  if (!item) throw new MwError("NOT_FOUND", `工程「${id}」不存在或不在默认工程目录中`);

  const resolvedRoot = await rootPath(root);
  if (!resolvedRoot) throw new MwError("NOT_FOUND", "默认工程目录不存在");
  const dir = join(resolvedRoot, `${item.id}.mwproj`);
  const resolvedDir = await realpath(dir);
  const info = await stat(resolvedDir);
  if (!isWithin(resolvedRoot, resolvedDir) || !info.isDirectory() || resolvedDir !== dir)
    throw new MwError("NOT_FOUND", `工程「${id}」不在默认工程目录中`);
  return { ...item, dir };
}

async function listDailyProjects(): Promise<ResolvedProject[]> {
  const root = await rootPath(join(mwHome(), "runs"));
  if (!root) return [];
  const latest = new Map<string, ResolvedProject>();
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const item = await resolveDailyProject(root, entry.name, true);
    if (!item) continue;
    const date = entry.name.slice(0, 8);
    const previous = latest.get(date);
    if (!previous || item.id > previous.id) latest.set(date, item);
  }
  return [...latest.values()];
}

async function resolveDailyProject(root: string, id: string, readyOnly = false) {
  const run = await readDailyProject(root, id);
  if (!run || (readyOnly && !isReviewableDailyRun(run.record))) return null;
  const { record, project, projectDir, path } = run;
  const title = Array.isArray(record.titleLines) ? record.titleLines.join("") : "";
  const state =
    record.status === "已导出" &&
    (!record.delivery || (record.delivery as { revision?: number }).revision !== project.revision)
      ? "有未导出的修改"
      : record.status;
  return {
    id,
    name: `${record.date} · ${title} · ${state}`,
    revision: project.revision,
    daily: true,
    dir: projectDir,
    dailyRunDir: path,
  };
}
