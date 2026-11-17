import { readdir, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { AvailableProject } from "../core/api";
import { MwError } from "../core/errors";
import { mwHome, projectsDir } from "../node/paths";
import { loadProject } from "../node/store";

export type ResolvedProject = AvailableProject & { dir: string };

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

/** Only direct, real project directories under MW_HOME/projects are discoverable. */
export async function listAvailableProjects(root = projectsDir()): Promise<AvailableProject[]> {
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
  if (root === projectsDir())
    projects.push(...(await listDailyProjects()).map(({ dir: _dir, ...item }) => item));
  return projects.sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"));
}

export async function resolveAvailableProject(
  id: string,
  root = projectsDir(),
): Promise<ResolvedProject> {
  const projects = await listAvailableProjects(root);
  const item = projects.find((project) => project.id === id);
  if (!item) throw new MwError("NOT_FOUND", `工程「${id}」不存在或不在默认工程目录中`);

  if (root === projectsDir()) {
    const daily = (await listDailyProjects()).find((x) => x.id === id);
    if (daily) return daily;
  }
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
    if (!entry.isDirectory() || !/^\d{8}-[a-zA-Z0-9-]+$/.test(entry.name)) continue;
    const dir = join(root, entry.name);
    try {
      const record = JSON.parse(
        await (await import("node:fs/promises")).readFile(join(dir, "run.json"), "utf8"),
      );
      if (
        record.runId !== entry.name ||
        record.date !== entry.name.slice(0, 8) ||
        typeof record.projectDir !== "string"
      )
        continue;
      const actual = await realpath(record.projectDir);
      const run = await realpath(dir);
      if (!isWithin(root, run) || !isWithin(run, actual)) continue;
      const p = await loadProject(actual);
      const title = Array.isArray(record.titleLines) ? record.titleLines.join("") : "";
      const state =
        record.status === "已导出" && record.delivery?.revision !== p.revision
          ? "有未导出的修改"
          : record.status;
      const item = {
        id: entry.name,
        name: `${record.date} · ${title} · ${state}`,
        revision: p.revision,
        daily: true,
        dir: actual,
      };
      const previous = latest.get(record.date);
      if (!previous || item.id > previous.id) latest.set(record.date, item);
    } catch {}
  }
  return [...latest.values()];
}
