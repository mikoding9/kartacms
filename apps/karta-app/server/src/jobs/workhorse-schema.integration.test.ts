/** Installing and upgrading the job queue's tables, and the rights on them. */
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installSchema as installOldSchema } from "workhorse-1-4";
import { createDb } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { missingFrom, waitForSchema } from "../db/wait.js";
import { migrateTo } from "../testing/migrations.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createJobService } from "./service.js";
import { tasksWith } from "./tasks.js";
import { createWorkhorseQueue } from "./workhorse.js";

/** How many migrations come before 0075, which goes with this queue. */
const BEFORE_THE_QUEUE = 74;

describe.skipIf(!adminUrl)("the job queue's schema (integration)", () => {
  let testDb: TestDatabase;
  const logs: string[] = [];
  const sql = async (text: string, params: unknown[] = []) =>
    (await testDb.query("superuser", text, params)).rows;
  const setup = (settings: Record<string, unknown> = {}) =>
    setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
      tasks: tasksWith(settings),
      log: (m) => logs.push(m),
    });
  const version = async () =>
    (await sql("select version from workhorse.schema_version"))[0]?.version;

  beforeEach(async () => {
    logs.length = 0;
    testDb = await createTestDatabase();
  });
  afterEach(() => testDb?.drop());

  /** As karta-app 1.4.0 of the queue would have left it. */
  async function installOld(): Promise<number> {
    const client = new pg.Client({ connectionString: testDb.urlFor("karta_owner") });
    await client.connect();
    try {
      await installOldSchema(client);
    } finally {
      await client.end();
    }
    return version();
  }

  it("is installed once by two replicas that start together, with the rights of both roles", async () => {
    await Promise.all([setup(), setup()]);
    expect(logs.filter((l) => l.startsWith("Installed the job queue"))).toHaveLength(1);
    for (const role of ["karta_app", "karta_worker", "karta_owner"] as const) {
      expect(await missingFrom(testDb.urlFor(role))).toBeUndefined();
    }
    // What a worker does each day, which needs the owner's rights.
    const asWorker = (text: string) => testDb.query("karta_worker", text);
    await asWorker("select workhorse.create_history_day_v1(current_date - 9)");
    const { rows } = await asWorker(
      "select workhorse.retire_history_partitions_v1('task_event', now() - interval '5 days', 9) as n",
    );
    expect(rows[0].n).toBe(1);
    await expect(asWorker("create table workhorse.nope (id int)")).rejects.toThrow(
      /permission denied/,
    );
  });

  it("is upgraded from 1.4.0, also by two at once, and gets its rights again", async () => {
    await migrateTo(testDb, BEFORE_THE_QUEUE);
    const old = await installOld();
    await Promise.all([setup(), setup()]);
    expect(await version()).toBeGreaterThan(old);
    expect(logs.filter((l) => l.startsWith("Upgraded the job queue"))).toHaveLength(1);
    expect(await missingFrom(testDb.urlFor("karta_worker"))).toBeUndefined();
  });

  it("makes good what an interrupted start, or a replaced function, left", async () => {
    await setup();
    await sql("alter function workhorse.create_history_day_v1(date) security invoker");
    expect(await missingFrom(testDb.urlFor("karta_app"))).toMatch(
      /^karta_app and karta_worker may not use the job queue/,
    );
    await setup();
    expect(await missingFrom(testDb.urlFor("karta_app"))).toBeUndefined();
  });

  it("asks for the right for temporary tables before it changes anything", async () => {
    await sql(`revoke temporary on database ${testDb.name} from public, karta_owner`);
    const grant = `GRANT TEMPORARY ON DATABASE ${testDb.name} TO karta_owner`;
    await expect(setup()).rejects.toThrow(grant);
    expect(await sql("select 1 from pg_namespace where nspname in ('karta', 'workhorse')")).toEqual(
      [],
    );
    await sql(grant);
    await setup();
  });

  it("makes a replica that doesn't migrate wait for the version and the rights", async () => {
    const waits = (why: RegExp) =>
      expect(waitForSchema(testDb.urlFor("karta_app"), { timeoutMs: 0 })).rejects.toThrow(why);
    await setup();
    await sql("revoke select on workhorse.task from karta_worker");
    await waits(/karta_worker may not use the job queue/);
    await sql("revoke usage on schema workhorse from karta_app");
    await waits(/the connected role may not use the job queue/);
    await sql("drop schema workhorse cascade");
    await waits(/the job queue \(the schema workhorse\) is missing/);
    await installOld();
    await sql("grant usage on schema workhorse to karta_app");
    await sql("grant select on all tables in schema workhorse to karta_app");
    await waits(/the job queue has version \d+, not \d+/);
    await setup();
    await waitForSchema(testDb.urlFor("karta_app"), { timeoutMs: 0 });
  });

  it("gives the budgets that are there the operator's new number", async () => {
    await setup();
    await sql(`select * from workhorse.sync_budgets_v1('karta',
      '[{"name": "ingest:x", "maxActive": 4}, {"name": "export", "maxActive": 2}]', false)`);
    await setup({ KARTA_USER_LOAD_CONCURRENCY: 1 });
    expect(
      await sql("select budget_name as name, max_active as size from workhorse.budget order by 1"),
    ).toEqual([
      { name: "export", size: 2 },
      { name: "ingest:x", size: 1 },
    ]);
  });

  it("ends what the queue before it had not finished, and asks for the schedules' runs again", async () => {
    await migrateTo(testDb, BEFORE_THE_QUEUE);
    const [layer] = await sql(
      `insert into karta.layers (slug, kind, source_type, title)
       values ('a', 'vector', 'upload', 'A') returning id`,
    );
    const [upload] = await sql(
      `insert into karta.uploads (storage_key, filename, size, content_type, status)
       values ('uploads/a', 'a.gpkg', 1, '', 'processing') returning id`,
    );
    const job = async (status: string) =>
      (
        await sql(
          `insert into karta.jobs (type, status, payload, hatchet_run_id, upload_id)
           values ('vector_ingest', $1, '{}', gen_random_uuid(), $2) returning id`,
          [status, upload.id],
        )
      )[0].id;
    const [running, done] = [await job("running"), await job("succeeded")];
    await sql(
      `insert into karta.layer_schedules (layer_id, url, every, run_id, run_token, job_id, last_status)
       values ($1, 'https://example.org/a', 'day', gen_random_uuid(), gen_random_uuid(), $2, 'running')`,
      [layer.id, running],
    );
    await setup();
    const db = createDb(testDb.urlFor("karta_app"), "10s");
    const jobs = createJobService(db, createWorkhorseQueue(db, tasksWith({})));
    expect(await jobs.failLost()).toBe(1);
    await db.$client.end();
    const of = async (id: string) =>
      (await sql("select status, error from karta.jobs where id = $1", [id]))[0];
    const error = "This job was interrupted before it finished. Retry it.";
    expect(await of(running)).toEqual({ status: "failed", error });
    expect(await of(done)).toEqual({ status: "succeeded", error: null });
    expect(await sql("select status, error from karta.uploads")).toEqual([
      { status: "failed", error },
    ]);
    const [schedule] = await sql("select * from karta.layer_schedules");
    expect(schedule).toMatchObject({ run_id: null, run_token: null, job_id: null });
    expect(schedule.run_requested_at).not.toBeNull();
  });
});
