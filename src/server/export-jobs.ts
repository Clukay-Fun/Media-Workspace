import { randomUUID } from "node:crypto";
import type { ExportEvent } from "../core/api";
import { MwError } from "../core/errors";
import { exportProject } from "../node/actions";
import { exportDaily } from "../node/daily";
import type { EventBus } from "./events";

// 导出任务：同一时间只跑一个（渲染会占满 CPU），进度通过 SSE 推给网页。

export type ExportJobs = {
  start: (out?: string) => string;
  startDaily: (runDir: string, revision: number, replace: boolean) => string;
  running: () => string | null;
  status: (jobId: string) => ExportEvent | undefined;
};

let globalCurrent: string | null = null;
// SSE 断开后工程会话可能被回收，任务结果需要独立保留。
const jobs = new Map<string, { dir: string; event: ExportEvent }>();

export function createExportJobs(
  dir: string,
  bus: EventBus,
  run: typeof exportProject = exportProject,
): ExportJobs {
  let current: string | null = null;
  const emit = (event: ExportEvent) => {
    jobs.set(event.jobId, { dir, event });
    bus.emit(event);
  };
  const begin = (kind: string) => {
    if (globalCurrent)
      throw new MwError("CONFLICT", "正在导出，等这次完成后再试", {
        hint: `任务 ${globalCurrent}`,
      });
    if (jobs.size >= 64) {
      const oldest = jobs.keys().next().value;
      if (oldest) jobs.delete(oldest);
    }
    const jobId = `${kind}-${randomUUID()}`;
    current = jobId;
    globalCurrent = jobId;
    emit({ type: "export", jobId, progress: 0, done: false });
    return jobId;
  };
  return {
    running: () => current,
    status: (jobId) => {
      const job = jobs.get(jobId);
      return job?.dir === dir ? job.event : undefined;
    },
    start: (out) => {
      const jobId = begin("export");
      let last = -1;
      run(dir, {
        out,
        onProgress: ({ progress }) => {
          // 每 1% 推一次，避免每帧都推
          const pct = Math.floor(progress * 100);
          if (pct === last) return;
          last = pct;
          emit({ type: "export", jobId, progress, done: false });
        },
      })
        .then((r) =>
          emit({
            type: "export",
            jobId,
            progress: 1,
            done: true,
            file: r.file,
            fontWarnings: r.fontWarnings,
          }),
        )
        .catch((e: unknown) =>
          emit({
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
      const jobId = begin("daily");
      void exportDaily(runDir, {
        replace,
        revision,
        deliverRoot: process.env.MW_DAILY_DELIVER_ROOT,
        onProgress: (progress) => emit({ type: "export", jobId, progress, done: false }),
      })
        .then((r) => {
          if (!r.ok)
            emit({
              type: "export",
              jobId,
              progress: 0,
              done: true,
              stage: r.stage,
              hint: r.hint,
              error: { code: r.code, message: r.message },
            });
          else
            emit({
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
          emit({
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
