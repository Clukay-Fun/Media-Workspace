import { MwError } from "../core/errors";
import { exportProject } from "../node/actions";
import { exportDaily } from "../node/daily";
import type { EventBus } from "./events";

// 导出任务：同一时间只跑一个（渲染会占满 CPU），进度通过 SSE 推给网页。

export type ExportJobs = {
  start: (out?: string) => string;
  startDaily: (runDir: string, revision: number, replace: boolean) => string;
  running: () => string | null;
};

let globalCurrent: string | null = null;

export function createExportJobs(
  dir: string,
  bus: EventBus,
  run: typeof exportProject = exportProject,
): ExportJobs {
  let current: string | null = null;
  let seq = 0;
  return {
    running: () => current,
    start: (out) => {
      if (globalCurrent) {
        throw new MwError("CONFLICT", "正在导出，等这次完成后再试", { hint: `任务 ${current}` });
      }
      const jobId = `export-${Date.now()}-${++seq}`;
      current = jobId;
      globalCurrent = jobId;
      let last = -1;
      bus.emit({ type: "export", jobId, progress: 0, done: false });
      run(dir, {
        out,
        onProgress: ({ progress }) => {
          // 每 1% 推一次，避免每帧都推
          const pct = Math.floor(progress * 100);
          if (pct === last) return;
          last = pct;
          bus.emit({ type: "export", jobId, progress, done: false });
        },
      })
        .then((r) =>
          bus.emit({
            type: "export",
            jobId,
            progress: 1,
            done: true,
            file: r.file,
            fontWarnings: r.fontWarnings,
          }),
        )
        .catch((e: unknown) =>
          bus.emit({
            type: "export",
            jobId,
            progress: 0,
            done: true,
            error: {
              code: e instanceof MwError ? e.code : "RENDER",
              message: String((e as Error)?.message ?? e),
            },
          }),
        )
        .finally(() => {
          current = null;
          globalCurrent = null;
        });
      return jobId;
    },
    startDaily: (runDir, revision, replace) => {
      if (globalCurrent) throw new MwError("CONFLICT", "正在导出，等这次完成后再试");
      const jobId = `daily-${Date.now()}-${++seq}`;
      current = jobId;
      globalCurrent = jobId;
      bus.emit({ type: "export", jobId, progress: 0, done: false });
      void exportDaily(runDir, {
        replace,
        revision,
        deliverRoot: process.env.MW_DAILY_DELIVER_ROOT,
        onProgress: (progress) => bus.emit({ type: "export", jobId, progress, done: false }),
      })
        .then((r) => {
          if (!r.ok)
            bus.emit({
              type: "export",
              jobId,
              progress: 0,
              done: true,
              stage: r.stage,
              hint: r.hint,
              error: { code: r.code, message: r.message },
            });
          else
            bus.emit({
              type: "export",
              jobId,
              progress: 1,
              done: true,
              file: r.deliverDir,
              files: r.files,
              revision: r.revision,
              stale: r.stale,
            });
        })
        .catch((e: unknown) =>
          bus.emit({
            type: "export",
            jobId,
            progress: 0,
            done: true,
            error: { code: "RENDER", message: String(e) },
          }),
        )
        .finally(() => {
          current = null;
          globalCurrent = null;
        });
      return jobId;
    },
  };
}
