/** The worker for downloads on the real Workhorse, two of them as two replicas have them. */
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb, type Db } from "../db/client.js";
import { transact } from "../db/retry.js";
import { setupDatabase } from "../db/setup.js";
import type { JobQueue } from "../jobs/queue.js";
import { tasksWith } from "../jobs/tasks.js";
import { createWorkhorseQueue } from "../jobs/workhorse.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { type BackgroundWorker, type TaskContext, TaskFailed, TaskTryAgain } from "./tasks.js";
import { type DownloadWorkerOptions, startDownloadWorker } from "./worker.js";

describe.skipIf(!adminUrl)("the worker for downloads (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let queue: JobQueue;
  let workers: BackgroundWorker[] = [];
  let logged: string[] = [];
  /** What is under way: lets go of each run by its id. */
  const open = new Map<string, () => void>();
  /** Every start of a run, with how often it was started before. */
  let starts: { id: string; retries: number }[] = [];

  const sql = async (text: string, params: unknown[] = []) =>
    (await testDb.query("superuser", text, params)).rows;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    db = createDb(testDb.urlFor("karta_app"), "10s");
    const tasks = tasksWith({});
    const quick = { firstSeconds: 0.1, factor: 1, maxSeconds: 0.1 };
    queue = createWorkhorseQueue(db, {
      ...tasks,
      app_schedule_run: { ...tasks.app_schedule_run, retryPause: quick },
    });
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });
  afterEach(async () => {
    for (const letGo of open.values()) letGo();
    await Promise.all(workers.map((w) => w.stop()));
    workers = [];
    logged = [];
    starts = [];
    await sql("truncate workhorse.task cascade");
  });

  const add = (host: string = randomUUID(), person: string = randomUUID()) =>
    transact(db, (tx) =>
      queue.add(tx, { task: "app_schedule_run", input: { layer_id: "l" }, person, host }),
    );
  /** Goes on until the test lets go of it, or the queue stops it: then it tells why. */
  const wait = (_: unknown, { runId, retries, signal }: TaskContext) =>
    new Promise<{ outcome: string }>((resolve) => {
      starts.push({ id: runId, retries });
      const end = (outcome: string) => {
        open.delete(runId);
        resolve({ outcome });
      };
      open.set(runId, () => end("ok"));
      signal.addEventListener("abort", () => end(String(signal.reason)));
    });
  function worker(options: Partial<DownloadWorkerOptions> = {}): BackgroundWorker {
    const made = startDownloadWorker({
      databaseUrl: testDb.urlFor("karta_app"),
      run: wait,
      log: (m) => logged.push(m),
      watchMs: 200,
      times: { heartbeatMs: 300, maintenanceIntervalMs: 200 },
      ...options,
    });
    workers.push(made);
    return made;
  }
  const until = (check: () => unknown) => vi.waitFor(check, { timeout: 15_000, interval: 50 });
  const outcome = async (id: string) =>
    (
      await sql(
        "select state, current_attempt as attempt, result, error from workhorse.task_outcome where task_id = $1",
        [id],
      )
    )[0];
  const ended = async (id: string, want: object) =>
    until(async () => expect(await outcome(id)).toMatchObject(want));

  it("keeps the limits over two replicas: four, two of a person, one from a host", async () => {
    worker();
    worker();
    const a = [await add("a", "ada"), await add("b", "ada"), await add("c", "ada")];
    const b = [await add("a", "bo"), await add("d", "bo"), await add("e", "cy"), await add("f")];
    await until(() => expect(open.size).toBe(4));
    await sleep(500);
    // Ada's third waits for her, Bo's first for the host, and the last for a place.
    expect([...open.keys()].sort()).toEqual([a[0], a[1], b[1], b[2]].sort());
    let most = 0;
    while (open.size > 0) {
      most = Math.max(most, open.size);
      [...open.values()][0]?.();
      await sleep(300);
    }
    expect(most).toBe(4);
    for (const id of [...a, ...b]) await ended(id, { state: "succeeded", attempt: 1 });
    expect(starts).toHaveLength(7);
  });

  it("tries again what may work in a while, and nothing else, and keeps our own words only", async () => {
    const errors = new Map<string, () => Error>();
    worker({
      run: async (_, { runId, retries }) => {
        starts.push({ id: runId, retries });
        await until(() => expect(errors.has(runId)).toBe(true));
        throw errors.get(runId)?.();
      },
    });
    const [failed, again, broken] = [await add(), await add(), await add()];
    errors.set(failed, () => new TaskFailed("The address answered with status 404."));
    errors.set(again, () => new TaskTryAgain("The connection broke."));
    errors.set(broken, () => new Error("select … where url = 'https://a.example/?key=x'"));
    await ended(failed, {
      state: "failed",
      attempt: 1,
      error: { name: "TaskFailed", message: "The address answered with status 404." },
    });
    await ended(again, {
      state: "failed",
      attempt: 4,
      error: { name: "TaskTryAgain", message: "The connection broke." },
    });
    await ended(broken, { state: "failed", attempt: 4 });
    expect(starts.filter((s) => s.id === again).map((s) => s.retries)).toEqual([0, 1, 2, 3]);
    const kept = JSON.stringify([
      await sql("select * from workhorse.task_outcome"),
      await sql("select * from workhorse.attempt_history"),
    ]);
    expect(kept).not.toMatch(/a\.example|worker\.ts|node_modules/);
    expect(kept).toContain("Something went wrong in");
    // The server's own log says what broke, each time.
    expect(logged.filter((m) => m.includes("app_schedule_run broke"))).toHaveLength(4);
  });

  it("tells a run that it was cancelled", async () => {
    worker();
    const id = await add();
    await until(() => expect(open.size).toBe(1));
    await transact(db, (tx) => queue.cancel(tx, id));
    await ended(id, { state: "canceled" });
    expect(open.size).toBe(0);
  });

  it("goes on after every connection was cut, with the run that is under way", async () => {
    worker();
    const first = await add();
    await until(() => expect(open.size).toBe(1));
    for (let i = 0; i < 3; i++) {
      await sql(
        `select pg_terminate_backend(pid) from pg_stat_activity
         where datname = current_database() and application_name = 'karta-app downloads'`,
      );
      await sleep(400);
    }
    const next = await add();
    await until(() => expect([...open.keys()]).toEqual([first, next]));
    for (const letGo of open.values()) letGo();
    for (const id of [first, next]) await ended(id, { state: "succeeded", attempt: 1 });
    expect(starts).toHaveLength(2);
  });

  it("starts the run of a dead worker again, and stops one that was only silent", async () => {
    const id = await add();
    // Another replica takes it, and is never heard of again.
    const { rows } = await testDb.query(
      "karta_app",
      "select task_id from workhorse.claim_v1('downloads', 'dead', 600000)",
    );
    expect(rows[0].task_id).toBe(id);
    worker({ silentMs: 1_000 });
    await until(() => expect(starts).toEqual([{ id, retries: 1 }]));
    // This one has lost its run by the next heartbeat, and the queue starts it again.
    const taken = await sql(
      `select workhorse.fail_v2(task_id, worker_id, fence_token, '{"name": "x", "message": "x"}', 0) as is
       from workhorse.task_runtime where task_id = $1`,
      [id],
    );
    expect(taken).toEqual([{ is: "ready" }]);
    await until(() => expect(starts).toHaveLength(2));
    await until(() => expect(open.size).toBe(1));
    open.get(id)?.();
    await ended(id, { state: "succeeded", attempt: 3, result: { outcome: "ok" } });
  });

  it("stops the old attempt first when it takes its own lost run again", async () => {
    const events: string[] = [];
    // No heartbeat in the meantime: nobody else would tell the first attempt.
    worker({
      times: { heartbeatMs: 3_000, maintenanceIntervalMs: 100 },
      run: (input, context) => {
        events.push(`${context.retries} starts`);
        return wait(input, context).then(async (r) => {
          await sleep(100);
          events.push(`${context.retries} ends: ${r.outcome}`);
          return r;
        });
      },
    });
    const id = await add();
    await until(() => expect(open.size).toBe(1));
    await sql(
      "update workhorse.task_runtime set expires_at = clock_timestamp() - interval '1 second'",
    );
    await until(() => expect(events).toContain("1 starts"));
    expect(events).toEqual(["0 starts", "0 ends: gone", "1 starts"]);
    open.get(id)?.();
    await ended(id, { state: "succeeded", attempt: 2 });
  });

  it("gives back what doesn't let go when it stops, without costing a try", async () => {
    const stubborn = worker({ run: () => new Promise(() => {}), stopMs: 300 });
    const id = await add();
    await until(async () =>
      expect(await sql("select state from workhorse.task_runtime")).toEqual([{ state: "active" }]),
    );
    const since = Date.now();
    await stubborn.stop();
    workers = [];
    expect(Date.now() - since).toBeLessThan(2_000);
    worker();
    await until(() => expect(starts).toEqual([{ id, retries: 0 }]));
  });
});
