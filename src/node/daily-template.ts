import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DailyTemplate, DEFAULT_DAILY_TEMPLATE } from "../core/daily-template";

export async function loadDailyTemplate(libraryDir: string): Promise<DailyTemplate> {
  return DailyTemplate.parse(
    JSON.parse(await readFile(join(libraryDir, "daily-template.json"), "utf8")),
  );
}

export async function ensureDailyTemplate(libraryDir: string): Promise<DailyTemplate> {
  await mkdir(libraryDir, { recursive: true });
  try {
    await writeFile(
      join(libraryDir, "daily-template.json"),
      `${JSON.stringify(DEFAULT_DAILY_TEMPLATE, null, 2)}\n`,
      { flag: "wx" },
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return loadDailyTemplate(libraryDir);
}
