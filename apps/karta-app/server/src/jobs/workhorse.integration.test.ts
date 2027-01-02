/** The queue on the real Workhorse: what its SQL gives to a worker, in which order. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, type Db } from "../db/client.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { setupDatabase } from "../db/setup.js";
import { addPerson } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import type { JobQueue, NewRun } from "./queue.js";
import { createJobService, type JobService } from "./service.js";
import { type Tasks, tasksWith } from "./tasks.js";
import { createWorkhorseQueue } from "./workhorse.js";

describe.skipIf(!adminUrl)("the job queue on Workhorse (integration)", () => {
  const tasks = tasksWith({});
  let testDb: TestDatabase;
  let db: Db;
  let queue: JobQueue;
  let jobs: JobService;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    db = createDb(testDb.urlFor("karta_app"), "10s");
    queue = createWorkhorseQueue(db, tasks);
    jobs = createJobService(db, queue);
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });
  beforeEach(async () => {
    await sql("delete from karta.jobs");
    await sql("truncate workhorse.task cascade");
  });

  const sql = async (text: string, params: unknown[] = []) =>
    (await testDb.query("superuser", text, params)).rows;
  const stateOf = async (runId: string) =>
    (
      await sql(
        `select state from workhorse.task_runtime where task_id = $1
         union all select state from workhorse.task_outcome where task_id = $1`,
        [runId],
      )
    )[0]?.state;
  const add = (run: NewRun) => transact(db, (tx) => queue.add(tx, run));
  /** The runs that a worker gets from a queue now, in their order, until there are no more. */
  async function claim(name: string, max = 1000): Promise<string[]> {
    const ids: string[] = [];
    while (ids.length < max) {
      const { rows } = await testDb.query(
        "karta_worker",
        "select task_id from workhorse.claim_v1($1, 'the test', 60000)",
        [name],
      );
      if (!rows[0]) break;
      ids.push(rows[0].task_id);
    }
    return ids;
  }
  const loads = (person: string | null, upload = "u"): NewRun => ({
    task: "vector_ingest",
    input: { upload_id: upload },
    person,
  });

  it("adds the row and its run together, ready at once, with the task's settings", async () => {
    const ada = await addPerson(testDb, "Ada", "admin");
    const job = await jobs.start({
      type: "vector_tile_build",
      payload: { layer_id: "l", max_zoom: 9 },
      createdBy: ada.id,
    });
    const [run] = await sql(
      `select r.state::text, r.queue_name, t.task_type, t.max_attempts, t.payload, t.tags,
         t.execution_timeout_ms::int as timeout, t.concurrency_key, r.budget_name
       from workhorse.task t join workhorse.task_runtime r on r.task_id = t.id where t.id = $1`,
      [job.runId],
    );
    expect(run).toEqual({
      state: "ready",
      queue_name: "heavy",
      task_type: "vector_tile_build",
      max_attempts: 3,
      payload: job.payload,
      tags: [`person:${ada.id}`],
      timeout: 7_200_000,
      concurrency_key: "layer:l",
      budget_name: null,
    });
    expect(await claim("heavy")).toEqual([job.runId]);
  });

  it("leaves neither after a rollback", async () => {
    await expect(
      transact(db, async (tx) => {
        await jobs.record(tx, { type: "noop", payload: {} });
        throw new Error("no");
      }),
    ).rejects.toThrow("no");
    expect(await db.$count(schema.jobs)).toBe(0);
    expect(await sql("select id from workhorse.task")).toEqual([]);
    expect(await claim("light")).toEqual([]);
  });

  it("cancels the run with the row, or neither", async () => {
    const job = await jobs.start({ type: "noop", payload: {} });
    const runId = job.runId as string;
    expect(await stateOf(runId)).toBe("ready");
    await expect(
      jobs.cancel(job.id, "system", {
        within: async () => {
          throw new Error("no");
        },
      }),
    ).rejects.toThrow("no");
    expect(await stateOf(runId)).toBe("ready");
    await jobs.cancel(job.id, "system");
    expect(await stateOf(runId)).toBe("canceled");
    expect(await claim("light")).toEqual([]);

    // One that the worker has is told to stop, and its row is settled already.
    const running = (await jobs.retry(job.id, "system")).runId as string;
    expect(running).not.toBe(runId);
    expect(await claim("light")).toEqual([running]);
    expect((await jobs.cancel(job.id, "system")).status).toBe("cancelled");
    const [{ requested }] = await sql(
      `select cancel_requested_at is not null as requested
       from workhorse.task_runtime where task_id = $1`,
      [running],
    );
    expect(requested).toBe(true);
    // A run that is over can be cancelled too: nothing happens.
    await transact(db, (tx) => queue.cancel(tx, runId));
  });

  it("declares a person's budget before their first run, also with no connection to spare", async () => {
    const small = createDb(testDb.urlFor("karta_app"), "5s", 1);
    try {
      const only = createWorkhorseQueue(small, tasks);
      await transact(small, (tx) => only.add(tx, loads("new")));
    } finally {
      await small.$client.end();
    }
    expect(
      await sql("select max_active from workhorse.budget where budget_name = 'ingest:new'"),
    ).toEqual([{ max_active: 4 }]);
  });

  it("never holds the claims of others up while a transaction that added a run is open", async () => {
    const first = await add(loads("a"));
    await transact(db, async (tx) => {
      await queue.add(tx, loads("b"));
      // Another person's first run meanwhile, and a worker.
      const other = await add(loads("c"));
      expect((await claim("loads")).sort()).toEqual([first, other].sort());
    });
    expect(await claim("loads")).toHaveLength(1);
  });

  it("refuses a run whose budget is unknown, instead of running it without a limit", async () => {
    const wrong = (values: object): Tasks => ({
      ...tasks,
      export: { ...tasks.export, ...values },
    });
    for (const [values, why] of [
      [{ budget: "export:{team}" }, /no usable budget/],
      [{ budgetSize: undefined }, /no usable budget/],
      // Workhorse itself refuses it.
      [{ budget: "new", budgetSize: 0 }, /./],
    ] as const) {
      const broken = createJobService(db, createWorkhorseQueue(db, wrong(values)));
      await expect(
        broken.start({ type: "export", payload: { export_id: "x", rules: [] } }),
      ).rejects.toThrow(why);
    }
    expect(await db.$count(schema.jobs)).toBe(0);
    expect(await sql("select id from workhorse.task")).toEqual([]);
  });

  it("keeps a key and a budget at the same time", async () => {
    const download = (host: string, person: string): NewRun => ({
      task: "app_schedule_run",
      input: { layer_id: "l" },
      person,
      host,
    });
    const a1 = await add(download("a", "ada"));
    await add(download("a", "bo")); // waits for the host
    const b1 = await add(download("b", "ada"));
    await add(download("c", "ada")); // the third of one person
    const table = await add({ ...download("", "cy"), host: null });
    const table2 = await add({ ...download("", "cy"), host: null });
    expect((await claim("downloads")).sort()).toEqual([a1, b1, table, table2].sort());
  });

  it("runs the builds of one layer one after the other, and those of others beside them", async () => {
    const build = (layer: string): NewRun => ({
      task: "vector_tile_build",
      input: { layer_id: layer },
      person: null,
    });
    const first = await add(build("a"));
    await add(build("a"));
    const other = await add(build("b"));
    expect(await claim("heavy")).toEqual([first, other]);
  });

  it("lets people take turns, and nobody who comes late goes before all", async () => {
    const order: string[] = [];
    const names = new Map<string, string>();
    for (const name of ["a1", "a2", "a3", "b1", "a4", "b2"]) {
      names.set(await add(loads(name[0] as string)), name);
    }
    // One starts, and then someone new comes: with those who wait for their next turn.
    const take = async (n: number) => {
      for (const id of await claim("loads", n)) order.push(names.get(id) as string);
    };
    await take(2);
    names.set(await add(loads("c")), "c1");
    await take(4);
    expect(order).toEqual(["a1", "b1", "a2", "b2", "c1", "a3"]);
  });

  it("gives the next person their turn though one has a hundred waiting", async () => {
    // A tool and a build take turns in the same queue.
    for (let i = 0; i < 101; i++) {
      await add({ task: "recipe_run", input: { n: i }, person: "many" });
    }
    const next = await add({ task: "raster_build", input: { upload_id: "u" }, person: "next" });
    expect(await claim("heavy", 2)).toContain(next);
    // And the last of the many still come in their order, after the other's.
    expect((await claim("heavy")).length).toBe(3);
  });

  it("gives no turns where the newest may matter to all: a queue of quick work", async () => {
    const ids: string[] = [];
    for (const person of ["a", "a", "b"]) {
      ids.push(await add({ task: "glyph_build", input: { font_id: "f" }, person }));
    }
    expect(await claim("light")).toEqual(ids);
  });
});
