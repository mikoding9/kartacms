import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { fakeQueue } from "../testing/fakes.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { type JobEvent, JobEventHub } from "./events.js";
import { createJobService } from "./service.js";

/** Waits for the first event that matches, or fails after two seconds. */
function next(hub: JobEventHub, match: (event: JobEvent) => boolean): Promise<JobEvent> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      stop();
      reject(new Error("no matching job event"));
    }, 2000);
    const stop = hub.subscribe((event) => {
      if (!match(event)) return;
      clearTimeout(timer);
      stop();
      resolve(event);
    });
  });
}

describe.skipIf(!adminUrl)("job events (integration, D-145)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let worker: pg.Client;
  let hub: JobEventHub;

  beforeAll(async () => {
    testDb = await createTestDatabase({ postgis: true });
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    db = createDb(testDb.urlFor("karta_app"), "5s");
    worker = new pg.Client({ connectionString: testDb.urlFor("karta_worker") });
    await worker.connect();
    hub = new JobEventHub({ listenUrl: testDb.urlFor("karta_app") });
    await hub.start();
  });

  afterAll(async () => {
    await hub?.stop();
    await worker?.end();
    await db?.$client.end();
    await testDb?.drop();
  });

  it("listens", () => {
    expect(hub.listening).toBe(true);
  });

  it("announces a new job, then the worker's progress and its end", async () => {
    const jobs = createJobService(db, fakeQueue());
    const created = next(hub, (e) => e.status === "queued");
    const job = await jobs.start({ type: "noop", payload: { message: "hi" } });
    expect(await created).toEqual({
      id: job.id,
      type: "noop",
      status: "queued",
      progress: 0,
      createdBy: null,
      layerId: null,
      uploadId: null,
      finishedAt: null,
      routine: false,
    });

    const running = next(hub, (e) => e.id === job.id && e.status === "running");
    await worker.query(
      "update karta.jobs set status = 'running', progress = 0.4, started_at = now() where id = $1",
      [job.id],
    );
    expect(await running).toMatchObject({ progress: 0.4, finishedAt: null });

    const done = next(hub, (e) => e.id === job.id && e.status === "succeeded");
    await worker.query(
      "update karta.jobs set status = 'succeeded', progress = 1, finished_at = '2026-12-23T01:02:03.456Z' where id = $1",
      [job.id],
    );
    expect(await done).toMatchObject({ progress: 1, finishedAt: "2026-12-23T01:02:03.456Z" });
  });

  it("stays quiet for a change of other columns, and for a rolled-back write", async () => {
    const jobs = createJobService(db, fakeQueue());
    // The job's own announcement comes after its insert: let it pass first.
    const created = next(hub, (e) => e.status === "queued");
    const job = await jobs.start({ type: "noop", payload: { message: "quiet" } });
    expect((await created).id).toBe(job.id);
    const seen: JobEvent[] = [];
    const stop = hub.subscribe((e) => {
      if (e.id === job.id) seen.push(e);
    });
    await worker.query("update karta.jobs set attempts = attempts + 1 where id = $1", [job.id]);
    await worker.query("begin");
    await worker.query("update karta.jobs set status = 'running' where id = $1", [job.id]);
    await worker.query("rollback");
    // A notification would arrive well within this.
    await new Promise((r) => setTimeout(r, 300));
    stop();
    expect(seen).toEqual([]);
  });

  it("tells of a lost connection and of its return (D-276)", async () => {
    const states: boolean[] = [];
    const stop = hub.onListening(() => states.push(hub.listening));
    // Its own role may end it.
    await db.$client.query(
      `select pg_terminate_backend(pid) from pg_stat_activity
        where datname = current_database() and application_name = 'karta-app job events listener'`,
    );
    await vi.waitFor(() => expect(states).toEqual([false, true]), { timeout: 5000 });
    stop();
    const created = next(hub, (e) => e.status === "queued");
    const job = await createJobService(db, fakeQueue()).start({
      type: "noop",
      payload: { message: "back" },
    });
    expect((await created).id).toBe(job.id);
  });
});
