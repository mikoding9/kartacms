/** What the triggers of migration 0074 tell the open panels (D-278). */
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setupDatabase } from "../db/setup.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { NOTICES_CHANNEL } from "./events.js";

describe.skipIf(!adminUrl)("news for the bell (integration, D-278)", () => {
  let testDb: TestDatabase;
  let listener: pg.Client;
  const heard: (string | undefined)[] = [];

  /** What is heard of a change that karta-app makes, whose rights the triggers run with. */
  async function told(text: string) {
    heard.length = 0;
    await testDb.query("karta_app", text);
    // What was sent before this answer has arrived with it.
    await new Promise((resolve) => setTimeout(resolve, 100));
    await listener.query("select 1");
    return [...heard];
  }

  beforeAll(async () => {
    testDb = await createTestDatabase({ postgis: true });
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    listener = new pg.Client({ connectionString: testDb.urlFor("karta_app") });
    await listener.connect();
    listener.on("notification", (msg) => heard.push(msg.payload));
    await listener.query(`listen ${NOTICES_CHANNEL}`);
    await testDb.query(
      "superuser",
      `insert into karta.layers (slug, title, kind, source_type, geometry_type)
       values ('roads', 'Roads', 'vector', 'upload', 'Point')`,
    );
    await testDb.query(
      "superuser",
      "insert into karta.layer_schedules (layer_id, url) select id, 'https://files.example/a' from karta.layers",
    );
  });
  afterAll(async () => {
    await listener?.end();
    await testDb?.drop();
  });

  it("tells of a schedule that failed, until it no longer counts as failed", async () => {
    const schedule = (set: string) => told(`update karta.layer_schedules set ${set}`);
    expect(await schedule("last_status = 'running', last_run_at = now()")).toEqual([]);
    expect(await schedule("last_status = 'ok', last_ended_at = now()")).toEqual([]);
    const failed = "last_status = 'failed', failures = failures + 1, last_ended_at = now()";
    expect(await schedule(failed)).toEqual(["schedules"]);
    expect(await schedule("run_seen_at = now(), next_run_at = now()")).toEqual([]);
    expect(await schedule("last_status = 'failed'")).toEqual([]);
    expect(await schedule(failed)).toEqual(["schedules"]);
    expect(await schedule("enabled = false")).toEqual(["schedules"]);
    expect(await schedule("last_status = 'running'")).toEqual(["schedules"]);
    expect(await schedule(failed)).toEqual(["schedules"]);
    expect(await told("delete from karta.layer_schedules")).toEqual(["schedules"]);
  });

  it("tells of a webhook that Karta turned off, and when it is on again or gone", async () => {
    const add = `insert into karta.webhooks (name, url, secret_ciphertext, events)
      values ('Hook', 'https://hooks.example/', '\\x00', '{job.failed}')`;
    expect(await told(add)).toEqual([]);
    const webhook = (set: string) => told(`update karta.webhooks set ${set}`);
    expect(await webhook("failing_since = now()")).toEqual([]);
    expect(await webhook("enabled = false, stopped_at = now()")).toEqual(["webhooks"]);
    expect(await webhook("enabled = true, stopped_at = null")).toEqual(["webhooks"]);
    expect(await told("delete from karta.webhooks")).toEqual([]);
  });
});
