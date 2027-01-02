/** `GET /api/background` and its metric (D-185), over PostgreSQL. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { waitForSchema } from "../db/wait.js";
import { databaseSources } from "../metrics/database.js";
import { testApi } from "../testing/api.js";
import { expectDocumented } from "../testing/openapi.js";
import { addPerson } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { recordRound, recordStart } from "./status.js";

describe.skipIf(!adminUrl)("background status (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  const sql = (text: string) => testDb.query("superuser", text);
  /** Workers as the job queue lists them, last heard of so many minutes ago. */
  async function workers(list: { queues: string[]; minutes?: number }[]) {
    await sql("delete from workhorse.worker_registry");
    for (const [i, { queues, minutes = 0 }] of list.entries()) {
      await testDb.query(
        "superuser",
        `insert into workhorse.worker_registry (worker_id, instance_id, hostname, pid, queue_name,
           queue_names, concurrency, lease_ms, heartbeat_ms, poll_ms, maintenance_interval_ms,
           maintenance_routine_poll_ms, registry_interval_ms, last_heartbeat_at)
         values ($1, gen_random_uuid(), 'h', 1, $2, $3, 1, 2, 1, 1, 100, 100, 100,
           now() - make_interval(mins => $4))`,
        [`w${i}`, queues[0], queues, minutes],
      );
    }
  }
  const APP = { queues: ["downloads"] };
  const WORKER = { queues: ["loads", "light"] };

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = createDb(testDb.urlFor("karta_app"), "10s");
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  it("waits for another replica to migrate, and sees what is missing as karta_app", async () => {
    const logs: string[] = [];
    let t = 0;
    const options = { log: (m: string) => logs.push(m), now: () => t };
    await expect(
      waitForSchema(testDb.urlFor("karta_app"), {
        ...options,
        sleep: async () => {
          t += 60_000;
        },
      }),
    ).rejects.toThrow(/not migrated to this version: karta\.\w+\.\w+ is missing/);
    expect(logs).toHaveLength(1);

    t = 0;
    await waitForSchema(testDb.urlFor("karta_app"), {
      ...options,
      sleep: () =>
        setupDatabase({
          migrationDatabaseUrl: testDb.urlFor("karta_owner"),
          dataSchema: "karta_data",
        }),
    });
    expect(logs.at(-1)).toBe("The database is migrated.");
    // An upgrade: the tables are there, and one lacks a column.
    await sql("alter table karta.layer_schedules rename column run_token to was_token");
    await expect(waitForSchema(testDb.urlFor("karta_app"), { timeoutMs: 0 })).rejects.toThrow(
      /karta\.layer_schedules\.run_token is missing/,
    );
    await sql("alter table karta.layer_schedules rename column was_token to run_token");
  });

  it("is stalled five minutes after the last round, or after the first start", async () => {
    const admin = await addPerson(testDb, "Ada", "admin");
    const viewer = await addPerson(testDb, "Vic", "viewer");
    const { app } = testApi(db);
    const ask = (id: string) => app.request("/api/background", { headers: { "x-test-user": id } });
    const status = async () => {
      const res = await ask(admin.id);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        lastRoundAt: string;
        stalled: boolean;
        workerStalled: boolean;
      };
      expectDocumented("getBackgroundStatus", 200, body);
      return body;
    };
    const metric = async () => {
      const source = databaseSources(db).find((s) => s.name === "background");
      return (await source?.read())?.[0];
    };

    expect((await ask(viewer.id)).status).toBe(403);
    expect(await status()).toEqual({
      lastRoundAt: null,
      stalled: false,
      workerSeenAt: null,
      workerStalled: false,
    });
    expect((await metric())?.samples).toEqual([]);
    await sql("update karta.background_status set created_at = now() - interval '6 min'");
    expect(await status()).toMatchObject({
      lastRoundAt: null,
      stalled: true,
      workerStalled: false,
    });

    // A round that worked, while the queue has no worker of karta-app.
    await workers([WORKER]);
    await recordRound(db);
    expect(await status()).toMatchObject({ lastRoundAt: null, stalled: true });
    await workers([APP, { ...APP, minutes: 3 }]);
    await recordRound(db);
    const now = await status();
    expect(now.stalled).toBe(false);
    expect(Math.abs(Date.now() - Date.parse(now.lastRoundAt))).toBeLessThan(60_000);
    expect(await metric()).toMatchObject({
      name: "karta_background_last_round_timestamp_seconds",
      samples: [{ value: expect.closeTo(Date.parse(now.lastRoundAt) / 1000, 0) }],
    });
    await sql("update karta.background_status set last_round_at = now() - interval '4 min'");
    expect((await status()).stalled).toBe(false);
    await sql("update karta.background_status set last_round_at = now() - interval '6 min'");
    expect((await status()).stalled).toBe(true);
  });

  it("gives a replica that starts after a pause two minutes, once until a round has run", async () => {
    const admin = await addPerson(testDb, "Eve", "admin");
    const { app } = testApi(db);
    const stalled = async () => {
      const res = await app.request("/api/background", { headers: { "x-test-user": admin.id } });
      return ((await res.json()) as { stalled: boolean }).stalled;
    };
    /** All that is stored was so many minutes earlier. */
    const pass = (minutes: number) =>
      sql(`update karta.background_status set created_at = created_at - interval '${minutes} min',
        last_round_at = last_round_at - interval '${minutes} min',
        started_at = started_at - interval '${minutes} min'`);

    // Installed without a replica for it, which comes later.
    await sql(`update karta.background_status set created_at = now() - interval '1 h',
      last_round_at = null, started_at = null`);
    expect(await stalled()).toBe(true);
    await recordStart(db);
    expect(await stalled()).toBe(false);
    await workers([APP]);
    await recordRound(db);

    await pass(60);
    expect(await stalled()).toBe(true);
    await recordStart(db);
    expect(await stalled()).toBe(false);
    // It never gets to a round, and starts over and over.
    for (let i = 0; i < 3; i++) {
      await pass(1);
      await recordStart(db);
    }
    expect(await stalled()).toBe(true);
    await workers([APP]);
    await recordRound(db);
    expect(await stalled()).toBe(false);
  });

  it("says when no karta-worker has been there for five minutes, while the rounds go on (D-239)", async () => {
    const admin = await addPerson(testDb, "Wanda", "admin");
    const { app } = testApi(db);
    const worker = async () => {
      const res = await app.request("/api/background", { headers: { "x-test-user": admin.id } });
      return ((await res.json()) as { workerStalled: boolean }).workerStalled;
    };
    const set = (values: string) => sql(`update karta.background_status set ${values}`);
    const ago = (minutes: number) => `now() - interval '${minutes} min'`;

    await set(`started_at = ${ago(60)}, worker_seen_at = null`);
    await workers([APP, WORKER]);
    await recordRound(db);
    expect(await worker()).toBe(false);
    // It signed off, or the queue has forgotten it: what was written down stays.
    await workers([APP]);
    await set(`worker_seen_at = ${ago(4)}`);
    await recordRound(db);
    expect(await worker()).toBe(false);
    await set(`worker_seen_at = ${ago(6)}`);
    await recordRound(db);
    expect(await worker()).toBe(true);
    // It died: the queue still lists it, with the last time.
    await workers([APP, { queues: ["heavy"], minutes: 6 }]);
    await set("worker_seen_at = null");
    await recordRound(db);
    expect(await worker()).toBe(true);
    // Both came back a moment ago: the worker may need its time.
    await set(`started_at = ${ago(1)}`);
    expect(await worker()).toBe(false);
    // Nobody looks for it: what is wrong is told of the background work alone.
    await set(`started_at = ${ago(60)}, last_round_at = ${ago(6)}`);
    expect(await worker()).toBe(false);
    // An upgrade: it was never written down.
    await set(`started_at = ${ago(4)}, last_round_at = now(), worker_seen_at = null`);
    expect(await worker()).toBe(false);
    await set(`started_at = ${ago(6)}`);
    expect(await worker()).toBe(true);
    await workers([APP, WORKER]);
    await recordRound(db);
    expect(await worker()).toBe(false);
  });
});
