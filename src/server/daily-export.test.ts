import { expect, it, vi } from "vitest";
import { createApp } from "./app";
import { createBus } from "./events";
import { createExportJobs } from "./export-jobs";

const mock = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("../node/daily", () => ({ exportDaily: mock.run }));
it("每日导出默认不覆盖，确认替换透传，运行中拒绝并发", async () => {
  const bus = createBus();
  const jobs = createExportJobs("/tmp/project", bus);
  const p = {
    id: "20261115-test",
    dir: "/tmp/project",
    dailyRunDir: "/tmp/run",
    bus,
    exports: jobs,
    register: (x: string) => x,
  };
  let activeJobs = jobs;
  const app = createApp({
    resolveProject: async (id) =>
      id === p.id ? { ...p, exports: activeJobs } : { ...p, id, exports: otherJobs },
  });
  const otherJobs = createExportJobs("/tmp/other-project", bus);
  const status = (jobId: string, project = p.id) =>
    app.request(`http://127.0.0.1:5170/api/export/${jobId}?project=${project}`, {
      headers: { host: "127.0.0.1:5170" },
    });
  const request = (replace?: boolean) =>
    app.request("http://127.0.0.1:5170/api/daily-export?project=20261115-test", {
      method: "POST",
      headers: { host: "127.0.0.1:5170", "content-type": "application/json" },
      body: JSON.stringify({ revision: 7, ...(replace === undefined ? {} : { replace }) }),
    });
  let resolve!: (x: any) => void;
  mock.run.mockImplementation(
    () =>
      new Promise((r) => {
        resolve = r;
      }),
  );
  const started = await request();
  expect(started.status).toBe(200);
  const { jobId } = await started.json();
  expect(await (await status(jobId)).json()).toMatchObject({ job: { jobId, done: false } });
  expect((await status(jobId, "other")).status).toBe(404);
  expect(mock.run).toHaveBeenCalledWith(
    "/tmp/run",
    expect.objectContaining({ revision: 7, replace: false }),
  );
  expect((await request()).status).toBe(409);
  resolve({ ok: false, code: "EXISTS", stage: "准备", message: "已有成品", hint: "确认替换" });
  await vi.waitFor(() => expect(jobs.running()).toBeNull());
  activeJobs = createExportJobs(p.dir, createBus());
  expect(await (await status(jobId)).json()).toMatchObject({
    job: { jobId, done: true, error: { code: "EXISTS" } },
  });
  expect((await request(true)).status).toBe(200);
  expect(mock.run).toHaveBeenLastCalledWith(
    "/tmp/run",
    expect.objectContaining({ revision: 7, replace: true }),
  );
  resolve({ ok: true, deliverDir: "/tmp/out", files: [], revision: 7, stale: false });
  await vi.waitFor(() => expect(activeJobs.running()).toBeNull());
});
