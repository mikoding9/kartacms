/** The database's part of a scrape (D-183), as the runtime role reads it. */
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createSourceReader, databaseSources } from "./database.js";
import { metricsText } from "./text.js";

describe.skipIf(!adminUrl)("metrics from the database (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  const read = async () =>
    metricsText(await createSourceReader(databaseSources(db), { log: console.warn })());

  beforeAll(async () => {
    testDb = await createTestDatabase();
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

  it("counts jobs, schedules and waiting webhook messages", async () => {
    await testDb.query(
      "superuser",
      `create table public.t (id integer primary key, geom geometry(Point, 4326));
       insert into karta.layers (slug, title, source_type, source_schema, source_table, kind)
         select 's' || n, 's', 'postgis_table', 'public', 't' || n, 'vector' from generate_series(1, 4) n;
       insert into karta.layer_schedules (layer_id, enabled, failures)
         select id, slug in ('s1', 's2'), case slug when 's2' then 3 when 's3' then 10 else 0 end
         from karta.layers;
       insert into karta.jobs (type, status, payload) values
         ('export', 'failed', '{}'), ('export', 'failed', '{}'), ('cleanup', 'queued', '{}');
       insert into karta.webhooks (id, name, url, secret_ciphertext, events)
         values ('00000000-0000-4000-8000-000000000001', 'w', 'https://a.example', '\\x00', '{}');
       delete from karta.webhook_deliveries;
       insert into karta.webhook_deliveries (webhook_id, event, payload, status)
         select '00000000-0000-4000-8000-000000000001', 'test', '{}', s::karta.delivery_status
         from unnest(array['pending', 'pending', 'delivered']) s;`,
    );
    const text = await read();
    expect(text).toContain('karta_jobs{type="export",state="failed"} 2');
    expect(text).toContain('karta_jobs{type="cleanup",state="queued"} 1');
    expect(text).toContain('karta_schedules{state="ok"} 1');
    expect(text).toContain('karta_schedules{state="failing"} 1');
    // The fourth was turned off by a person.
    expect(text).toContain('karta_schedules{state="stopped"} 1');
    expect(text).toContain("karta_webhook_messages_waiting 2");
    expect(text).toContain('karta_metrics_source_up{source="webhooks"} 1');
  });

  it("leaves out a table that is locked, and leaves the pool's own timeout as it was", async () => {
    const holder = createDb(testDb.urlFor("superuser"), "30s");
    await holder
      .transaction(async (tx) => {
        await tx.execute(sql`lock table karta.jobs in access exclusive mode`);
        const text = await read();
        expect(text).toContain('karta_metrics_source_up{source="jobs"} 0');
        expect(text).toContain('karta_metrics_source_up{source="schedules"} 1');
      })
      .finally(() => holder.$client.end());
    expect(await read()).toContain('karta_metrics_source_up{source="jobs"} 1');
    const shown = await db.execute(sql`show statement_timeout`);
    expect(shown.rows).toEqual([{ statement_timeout: "5s" }]);
  });
});
