import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, type Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { setupDatabase } from "../db/setup.js";
import { ApiError } from "../errors.js";
import { type FakeQueue, fakeQueue, runOf } from "../testing/fakes.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createJobService, type JobRow, type JobService } from "./service.js";

/** The worker's first update of a run (contract): claims the job unless it was cancelled. */
const WORKER_CLAIM = `
  update karta.jobs set status = 'running', attempts = attempts + 1, started_at = now(),
    progress = 0, error = null
  where id = $1 and status in ('queued', 'running') returning id`;

async function apiError(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (e) {
    if (e instanceof ApiError) return `${e.status} ${e.code}`;
    throw e;
  }
  return "no error";
}

describe.skipIf(!adminUrl)("job service (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let queue: FakeQueue;
  let jobs: JobService;

  beforeAll(async () => {
    testDb = await createTestDatabase({ postgis: true });
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    db = createDb(testDb.urlFor("karta_app"), "5s");
  });

  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  beforeEach(() => {
    queue = fakeQueue();
    jobs = createJobService(db, queue);
  });

  /** As the worker leaves one. */
  async function failed(started: Promise<JobRow>): Promise<JobRow> {
    const job = await started;
    await testDb.query("karta_worker", "update karta.jobs set status = 'failed' where id = $1", [
      job.id,
    ]);
    return job;
  }

  it("records the job with its run, whose payload has the job's id", async () => {
    const job = await jobs.start({ type: "noop", payload: { message: "hi" } });
    expect(job).toMatchObject({ type: "noop", status: "queued", runId: runOf(1) });
    expect(job.payload).toEqual({ job_id: job.id, message: "hi" });
    expect(queue.added).toMatchObject([
      { task: "noop", input: { job_id: job.id, message: "hi" }, runId: runOf(1) },
    ]);
  });

  it("leaves no row when the run can't be added, and a retry changes nothing either", async () => {
    const count = () => db.$count(schema.jobs);
    const before = await count();
    queue.failWith = new Error("no room");
    await expect(jobs.start({ type: "noop", payload: {} })).rejects.toThrow("no room");
    expect(await count()).toBe(before);

    queue.failWith = undefined;
    const job = await jobs.start({ type: "noop", payload: {} });
    await jobs.cancel(job.id, "system");
    queue.failWith = new Error("no room");
    await expect(jobs.retry(job.id, "system")).rejects.toThrow("no room");
    expect(await jobs.get(job.id, "system")).toMatchObject({
      status: "cancelled",
      runId: job.runId,
    });
  });

  it("retries only failed or cancelled jobs, resetting what the last run wrote", async () => {
    const job = await jobs.start({ type: "noop", payload: {} });
    expect(await apiError(jobs.retry(job.id, "system"))).toBe("409 job_not_retryable");

    await testDb.query("karta_worker", WORKER_CLAIM, [job.id]);
    await testDb.query(
      "karta_worker",
      `update karta.jobs set status = 'failed', progress = 0.4, error = 'bad file',
         result = '{"x":1}', finished_at = now() where id = $1 and status = 'running'`,
      [job.id],
    );
    const retried = await jobs.retry(job.id, "system");
    expect(retried).toMatchObject({
      status: "queued",
      progress: 0,
      error: null,
      result: null,
      startedAt: null,
      finishedAt: null,
      attempts: 1,
      runId: runOf(2),
    });

    await testDb.query(
      "karta_worker",
      "update karta.jobs set status = 'succeeded', finished_at = now() where id = $1",
      [job.id],
    );
    expect(await apiError(jobs.retry(job.id, "system"))).toBe("409 job_not_retryable");
  });

  it("cancels queued and running jobs with their runs, and the worker then stands down", async () => {
    const job = await jobs.start({ type: "noop", payload: {} });
    const cancelled = await jobs.cancel(job.id, "system");
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.finishedAt).toBeInstanceOf(Date);
    expect(queue.cancelled).toEqual([runOf(1)]);
    expect(await apiError(jobs.cancel(job.id, "system"))).toBe("409 job_not_cancellable");
    // The worker's guarded claim finds nothing to do.
    expect((await testDb.query("karta_worker", WORKER_CLAIM, [job.id])).rowCount).toBe(0);

    const running = await jobs.start({ type: "noop", payload: {} });
    await testDb.query("karta_worker", WORKER_CLAIM, [running.id]);
    expect((await jobs.cancel(running.id, "system")).status).toBe("cancelled");
    expect(queue.cancelled).toEqual([runOf(1), runOf(2)]);
  });

  it("lets only one of two concurrent retries or cancels through", async () => {
    const job = await failed(jobs.start({ type: "noop", payload: {} }));
    const retries = await Promise.allSettled([
      jobs.retry(job.id, "system"),
      jobs.retry(job.id, "system"),
    ]);
    expect(retries.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(queue.added).toHaveLength(2);

    const cancels = await Promise.allSettled([
      jobs.cancel(job.id, "system"),
      jobs.cancel(job.id, "system"),
    ]);
    expect(cancels.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = cancels.find((r) => r.status === "rejected");
    expect((rejected as PromiseRejectedResult).reason).toMatchObject({
      code: "job_not_cancellable",
    });
  });

  it("puts the upload back to uploaded when an ingest is retried", async () => {
    const [upload] = (
      await testDb.query(
        "karta_app",
        `insert into karta.uploads (storage_key, filename, size, content_type, status, error)
         values ('uploads/x/a.gpkg', 'a.gpkg', 10, 'application/octet-stream', 'failed', 'bad')
         returning id`,
      )
    ).rows;
    const job = await failed(
      jobs.start({
        type: "vector_ingest",
        payload: { upload_id: upload.id },
        uploadId: upload.id,
      }),
    );
    await jobs.retry(job.id, "system");
    const [after] = (
      await testDb.query("karta_app", "select status, error from karta.uploads where id = $1", [
        upload.id,
      ])
    ).rows;
    expect(after).toEqual({ status: "uploaded", error: null });
  });

  it("marks the upload failed when its ingest is cancelled, and a retry puts it back", async () => {
    const [upload] = (
      await testDb.query(
        "karta_app",
        `insert into karta.uploads (storage_key, filename, size, content_type, status)
         values ('uploads/y/b.gpkg', 'b.gpkg', 10, 'application/octet-stream', 'processing')
         returning id`,
      )
    ).rows;
    const job = await jobs.start({
      type: "vector_ingest",
      payload: { upload_id: upload.id },
      uploadId: upload.id,
    });
    await jobs.cancel(job.id, "system");
    const status = async () =>
      (
        await testDb.query("karta_app", "select status, error from karta.uploads where id = $1", [
          upload.id,
        ])
      ).rows[0];
    expect(await status()).toEqual({ status: "failed", error: "Loading was cancelled." });
    await jobs.retry(job.id, "system");
    expect(await status()).toEqual({ status: "uploaded", error: null });
  });

  it("pages, sorts and searches the list, with % and _ taken literally (D-143)", async () => {
    const made = [];
    for (const [error, minutesAgo, finished] of [
      ["D143 100% broken", 30, true],
      ["D143 a_b broken", 20, false],
      ["D143 axb broken", 10, true],
    ] as const) {
      const job = await jobs.start({ type: "noop", payload: {} });
      await testDb.query(
        "karta_owner",
        `update karta.jobs set status = 'failed', error = $2,
           created_at = now() - make_interval(mins => $3),
           finished_at = case when $4 then now() - make_interval(mins => $3) end
         where id = $1`,
        [job.id, error, minutesAgo, finished],
      );
      made.push(job.id);
    }
    const [oldest, middle, newest] = made;
    const ids = async (filter: Parameters<JobService["list"]>[0]) => {
      const page = await jobs.list(filter, "system");
      return { ids: page.jobs.map((job) => job.id), total: page.total };
    };
    expect(await ids({ q: "d143" })).toEqual({ ids: [newest, middle, oldest], total: 3 });
    expect(await ids({ q: "d143", sort: { field: "created", descending: false } })).toEqual({
      ids: [oldest, middle, newest],
      total: 3,
    });
    expect(await ids({ q: "d143", limit: 1, offset: 1 })).toEqual({ ids: [middle], total: 3 });
    expect(await ids({ q: "100%" })).toEqual({ ids: [oldest], total: 1 });
    expect(await ids({ q: "a_b" })).toEqual({ ids: [middle], total: 1 });
    // Unfinished jobs go last in both directions.
    for (const descending of [true, false]) {
      const { ids: order } = await ids({ q: "d143", sort: { field: "finished", descending } });
      expect(order.at(-1)).toBe(middle);
    }
    expect(await ids({ q: "d143", status: ["queued", "running"] })).toEqual({ ids: [], total: 0 });
    expect((await ids({ q: "d143", status: ["failed"], type: ["noop"] })).total).toBe(3);
  });

  it("lists newest first with filters and a limit, and answers 404 for unknown ids", async () => {
    const a = await jobs.start({ type: "noop", payload: {} });
    const b = await jobs.start({ type: "drop_uploaded_table", payload: { table: "t_0000" } });
    const all = (await jobs.list({}, "system")).jobs;
    expect(all[0]?.id).toBe(b.id);
    expect(all[1]?.id).toBe(a.id);
    const dropped = await jobs.list({ type: ["drop_uploaded_table"] }, "system");
    expect(dropped.jobs.map((j) => j.id)).toEqual([b.id]);
    expect(dropped.total).toBe(1);
    const succeeded = (await jobs.list({ status: ["succeeded"] }, "system")).jobs;
    expect(succeeded.length).toBeGreaterThan(0);
    expect(succeeded.every((j) => j.status === "succeeded")).toBe(true);
    const first = await jobs.list({ limit: 1 }, "system");
    expect(first.jobs).toHaveLength(1);
    expect(first.total).toBeGreaterThan(1);
    expect((await jobs.get(a.id, "system")).id).toBe(a.id);
    expect(await apiError(jobs.get("nope", "system"))).toBe("404 job_not_found");
    expect(await apiError(jobs.get("00000000-0000-4000-8000-000000000000", "system"))).toBe(
      "404 job_not_found",
    );
    expect(await apiError(jobs.cancel("nope", "system"))).toBe("404 job_not_found");
  });
});
