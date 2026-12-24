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
import { recordRound } from "./status.js";

describe.skipIf(!adminUrl)("background status (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  const sql = (text: string) => testDb.query("superuser", text);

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
      const body = (await res.json()) as { lastRoundAt: string; stalled: boolean };
      expectDocumented("getBackgroundStatus", 200, body);
      return body;
    };
    const metric = async () => {
      const source = databaseSources(db).find((s) => s.name === "background");
      return (await source?.read())?.[0];
    };

    expect((await ask(viewer.id)).status).toBe(403);
    expect(await status()).toEqual({ lastRoundAt: null, stalled: false });
    expect((await metric())?.samples).toEqual([]);
    await sql("update karta.background_status set created_at = now() - interval '6 min'");
    expect(await status()).toEqual({ lastRoundAt: null, stalled: true });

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
});
