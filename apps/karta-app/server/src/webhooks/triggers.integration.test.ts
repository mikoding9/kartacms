/**
 * The triggers that write webhook messages (D-177, migration 0035), over
 * PostgreSQL as the runtime roles: what is told and what isn't, once each, and
 * that they never break, hold up or outlive the change they tell of.
 */
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, type Db } from "../db/client.js";
import { WEBHOOK_EVENTS } from "../db/schema.js";
import { setupDatabase } from "../db/setup.js";
import { addUploadLayer, TEST_APP_URL, testApi } from "../testing/api.js";
import { addPerson } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase, type TestRole } from "../testing/pg.js";
import { expectWebhookBody } from "../testing/webhooks.js";

describe.skipIf(!adminUrl)("webhook triggers (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let api: ReturnType<typeof testApi>;
  let admin: string;
  const clients: pg.Client[] = [];

  const sql = async (text: string, params?: unknown[], role: TestRole = "superuser") =>
    (await testDb.query(role, text, params)).rows;

  async function hook(
    options: { events?: readonly string[]; layerIds?: string[] | null; enabled?: boolean } = {},
  ): Promise<string> {
    const [row] = await sql(
      `insert into karta.webhooks (name, url, secret_ciphertext, events, layer_ids, enabled)
       values ('Hook', 'https://hooks.example/', '', $1, $2, $3) returning id`,
      [options.events ?? WEBHOOK_EVENTS, options.layerIds ?? null, options.enabled ?? true],
    );
    return row.id;
  }
  /** The events told so far, oldest first, and then forgotten. Each body must be exact. */
  async function told(webhookId?: string): Promise<string[]> {
    const rows = await sql(
      `with gone as (delete from karta.webhook_deliveries
         where $1::uuid is null or webhook_id = $1 returning event, created_at, subject_id, payload)
       select event, subject_id, payload from gone order by created_at, event`,
      [webhookId ?? null],
    );
    // The cleanup's test makes up rows of its own, which are no messages.
    for (const row of rows) if (row.subject_id !== null) expectWebhookBody(row);
    return rows.map((r) => r.event);
  }
  async function connect(role: TestRole): Promise<pg.Client> {
    const client = new pg.Client({ connectionString: testDb.urlFor(role) });
    client.on("error", () => {});
    await client.connect();
    clients.push(client);
    return client;
  }
  async function ask(method: string, path: string, body?: unknown, headers = {}) {
    const res = await api.app.request(`/api${path}`, {
      method,
      headers: {
        origin: TEST_APP_URL,
        "x-test-user": admin,
        "content-type": "application/json",
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    expect(res.status, text).toBeLessThan(400);
    // biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
    return (text ? JSON.parse(text) : undefined) as any;
  }

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    admin = (await addPerson(testDb, "Ada", "admin")).id;
    db = createDb(testDb.urlFor("karta_app"), "10s");
    api = testApi(db);
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });
  beforeEach(async () => {
    await sql("delete from karta.webhooks");
  });
  afterEach(async () => {
    for (const client of clients.splice(0)) await client.end().catch(() => {});
  });

  it("tells of a layer the worker makes, once, with nothing but what D-177 lists", async () => {
    await hook();
    const { id } = await addUploadLayer(testDb);
    const rows = await sql("select * from karta.webhook_deliveries");
    expect(rows).toHaveLength(1);
    const [layer] = await sql("select slug, title from karta.layers where id = $1", [id]);
    expectWebhookBody(rows[0]);
    expect(rows[0]).toMatchObject({
      event: "layer.created",
      subject_id: id,
      status: "pending",
      attempts: 0,
      payload: {
        type: "layer.created",
        timestamp: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
        data: { id, slug: layer.slug, title: layer.title, visibility: "private" },
      },
    });
    expect(Object.keys(rows[0].payload.data).sort()).toEqual(["id", "slug", "title", "visibility"]);
    expect(Math.abs(Date.parse(rows[0].payload.timestamp) - Date.now())).toBeLessThan(60_000);
  });

  it("tells of a layer's changes through the API, and of nothing that isn't one", async () => {
    const { id } = await addUploadLayer(testDb);
    await hook();
    await ask("PATCH", `/layers/${id}`, {
      title: "Schools",
      keywords: ["a"],
      visibility: "public",
    });
    expect(await told()).toEqual(["layer.updated"]);
    await ask("PATCH", `/layers/${id}`, { title: "Schools" });
    expect(await told()).toEqual([]);
    // Another zoom range is a new revision, and no new data.
    await ask("PATCH", `/layers/${id}`, { maxZoom: 12 });
    expect(await told()).toEqual(["layer.updated"]);
    await sql(
      `update karta.layers set thumbnail_id = gen_random_uuid(), thumbnail_type = 'image/png',
         updated_at = now() where id = $1`,
      [id],
      "karta_app",
    );
    expect(await told()).toEqual([]);
    const { style } = await ask("POST", `/layers/${id}/styles`, { name: "Second" });
    expect(await told()).toEqual([]);
    await ask("POST", `/layers/${id}/styles/${style.id}/default`);
    expect(await told()).toEqual(["layer.updated"]);
    await sql(
      "update karta.styles set spec = '{\"layers\": []}' where id = $1",
      [style.id],
      "karta_app",
    );
    expect(await told()).toEqual(["layer.updated"]);
    await ask("DELETE", `/layers/${id}`);
    expect(await told()).toEqual(["layer.deleted"]);
  });

  it("gathers a layer's data changes into one message, a minute after the first", async () => {
    const { id } = await addUploadLayer(testDb);
    await hook();
    await ask("POST", `/layers/${id}/refresh`, {});
    const [first] = await sql("select * from karta.webhook_deliveries");
    expect(first.event).toBe("layer.data_changed");
    const wait = first.next_attempt_at.getTime() - first.created_at.getTime();
    expect(wait).toBe(60_000);
    // The title as it is at the last change.
    await sql("update karta.layers set title = 'Newer' where id = $1", [id]);
    await ask("POST", `/layers/${id}/items`, {
      properties: { name: "C", region: "West" },
      geometry: { type: "Point", coordinates: [13, 52] },
    });
    const changed = await sql(
      "select * from karta.webhook_deliveries where event = 'layer.data_changed'",
    );
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatchObject({ id: first.id, next_attempt_at: first.next_attempt_at });
    expect(changed[0].payload.data.title).toBe("Newer");
    // One that is being sent, or was, takes no more.
    await sql("update karta.webhook_deliveries set attempts = 1");
    await ask("POST", `/layers/${id}/refresh`, {});
    expect((await told()).filter((e) => e === "layer.data_changed")).toHaveLength(2);
  });

  it("takes the worker's swap of table and build for new data, but not a first build", async () => {
    const { id } = await addUploadLayer(testDb);
    await hook();
    await sql(
      `update karta.layers set source_table = source_table || '_2', revision = revision + 1
       where id = $1`,
      [id],
      "karta_worker",
    );
    expect(await told()).toEqual(["layer.data_changed"]);
    const build = async () => {
      const [row] = await sql(
        `insert into karta.builds (id, layer_id, format, storage_key, size, min_zoom, max_zoom)
         values (gen_random_uuid(), $1, 'pmtiles', gen_random_uuid()::text, 1, 0, 4) returning id`,
        [id],
        "karta_worker",
      );
      await sql(
        "update karta.layers set current_build_id = $1, mode = 'published' where id = $2",
        [row.id, id],
        "karta_worker",
      );
    };
    await build();
    expect(await told()).toEqual(["layer.updated"]);
    await build();
    expect(await told()).toEqual(["layer.data_changed"]);
  });

  it("tells one save of a map once", async () => {
    const layers = [await addUploadLayer(testDb), await addUploadLayer(testDb)];
    await hook();
    const { map } = await ask("POST", "/maps", {
      title: "Town",
      layerIds: layers.map((l) => l.id),
    });
    const [created] = await sql("select payload from karta.webhook_deliveries");
    expect(created.payload.data).toEqual({
      id: map.id,
      slug: map.slug,
      title: "Town",
      visibility: "private",
    });
    expect(await told()).toEqual(["map.created"]);
    const save = (revision: number, layerIds: string[]) =>
      ask("PUT", `/maps/${map.id}`, {
        revision,
        slug: map.slug,
        title: "Town 2",
        description: null,
        basemapId: null,
        noBasemap: false,
        view: null,
        layers: layerIds.map((layerId) => ({ layerId, styleId: null, visible: true, opacity: 1 })),
      });
    const saved = await save(map.revision, [layers[1]?.id ?? "", layers[0]?.id ?? ""]);
    expect(await told()).toEqual(["map.updated"]);
    await sql(
      "update karta.maps set thumbnail_id = gen_random_uuid(), thumbnail_type = 'image/png' where id = $1",
      [map.id],
      "karta_app",
    );
    expect(await told()).toEqual([]);
    await ask("POST", `/maps/${map.id}/visibility`, { visibility: "public" });
    expect(await told()).toEqual(["map.updated"]);
    expect(saved.map.revision).toBe(map.revision + 1);
    // Deleting a layer changes the maps it is on.
    await ask("DELETE", `/layers/${layers[0]?.id}`);
    expect(await told()).toEqual(["layer.deleted", "map.updated"]);
    await ask("DELETE", `/maps/${map.id}`);
    expect(await told()).toEqual(["map.deleted"]);
  });

  it("tells of a failed job without its error, and not of other outcomes", async () => {
    await hook();
    const { id: layerId } = await addUploadLayer(testDb);
    await told();
    const job = async (layer: string | null) =>
      (
        await sql(
          `insert into karta.jobs (type, status, payload, layer_id, created_by)
           values ('vector_ingest', 'running', '{"secret": 1}', $1, $2) returning id`,
          [layer, admin],
        )
      )[0].id;
    const end = (id: string, status: string) =>
      sql(
        "update karta.jobs set status = $2::karta.job_status, error = 'no table city.secret' where id = $1",
        [id, status],
        "karta_worker",
      );
    const failed = await job(layerId);
    await end(failed, "failed");
    await end(failed, "failed");
    const rows = await sql("select payload, subject_id from karta.webhook_deliveries");
    expect(rows).toHaveLength(1);
    expect(rows[0].subject_id).toBe(failed);
    expect(rows[0].payload.data).toEqual({
      id: failed,
      job_type: "vector_ingest",
      layer: expect.objectContaining({ id: layerId, visibility: "private" }),
    });
    expect(JSON.stringify(rows)).not.toMatch(/secret|Ada/);
    expect(await told()).toEqual(["job.failed"]);
    await end(await job(layerId), "succeeded");
    await end(await job(layerId), "cancelled");
    expect(await told()).toEqual([]);
    await end(await job(null), "failed");
    const [bare] = await sql("select payload from karta.webhook_deliveries");
    expect(bare.payload.data.layer).toBeNull();
  });

  it("tells each webhook what it asked for", async () => {
    const [a, b] = [await addUploadLayer(testDb), await addUploadLayer(testDb)];
    const deletions = await hook({ events: ["layer.deleted"] });
    const chosen = await hook({ layerIds: [a.id] });
    const off = await hook({ enabled: false });
    await ask("PATCH", `/layers/${a.id}`, { title: "A2" });
    await ask("PATCH", `/layers/${b.id}`, { title: "B2" });
    await sql(`insert into karta.jobs (type, status, payload) values ('cleanup', 'running', '{}')`);
    await sql("update karta.jobs set status = 'failed' where type = 'cleanup'");
    const { map } = await ask("POST", "/maps", { title: "Any" });
    await ask("DELETE", `/maps/${map.id}`);
    await ask("DELETE", `/layers/${a.id}`);
    await ask("DELETE", `/layers/${b.id}`);
    expect(await told(deletions)).toEqual(["layer.deleted", "layer.deleted"]);
    expect(await told(chosen)).toEqual([
      "layer.updated",
      "map.created",
      "map.deleted",
      "layer.deleted",
    ]);
    expect(await told(off)).toEqual([]);
  });

  it("says nothing of a change that is rolled back", async () => {
    const { id } = await addUploadLayer(testDb);
    await hook();
    const app = await connect("karta_app");
    await app.query("begin");
    await app.query(
      "update karta.layers set title = 'Never', revision = revision + 1 where id = $1",
      [id],
    );
    await app.query("rollback");
    expect(await told()).toEqual([]);
  });

  it("keeps a waiting message back until the change added to it can be seen", async () => {
    const { id } = await addUploadLayer(testDb);
    await hook();
    await ask("POST", `/layers/${id}/refresh`, {});
    await sql("update karta.webhook_deliveries set next_attempt_at = now()");
    const app = await connect("karta_app");
    await app.query("begin");
    await app.query("update karta.layers set revision = revision + 1 where id = $1", [id]);
    const due = () =>
      sql(
        `select id from karta.webhook_deliveries
         where status = 'pending' and next_attempt_at <= now() for update skip locked`,
      );
    expect(await due()).toHaveLength(0);
    await app.query("commit");
    expect(await due()).toHaveLength(1);
  });

  it("goes through when its messages can't be written", async () => {
    const { id } = await addUploadLayer(testDb);
    await hook();
    await sql(
      "alter table karta.webhook_deliveries add constraint broken check (event = 'never') not valid",
    );
    try {
      await ask("PATCH", `/layers/${id}`, { title: "Still saved" });
      await ask("POST", `/layers/${id}/refresh`, {});
      const { map } = await ask("POST", "/maps", { title: "Saved too", layerIds: [id] });
      await ask("DELETE", `/maps/${map.id}`);
    } finally {
      await sql("alter table karta.webhook_deliveries drop constraint broken");
    }
    const [layer] = await sql("select title from karta.layers where id = $1", [id]);
    expect(layer.title).toBe("Still saved");
    expect(await told()).toEqual([]);
  });

  it("waits for nobody who changes, deletes or sends for a webhook", async () => {
    const { id } = await addUploadLayer(testDb);
    const [changing, deleting] = [await hook(), await hook()];
    const other = await connect("karta_app");
    await other.query("begin");
    await other.query("update karta.webhooks set failing_since = now() where id = $1", [changing]);
    await other.query("delete from karta.webhooks where id = $1", [deleting]);
    const app = await connect("karta_app");
    // Far below lock_timeout: it must not wait at all.
    await app.query("set statement_timeout = '1s'");
    await app.query(
      "update karta.layers set title = 'Quick', revision = revision + 1 where id = $1",
      [id],
    );
    await other.query("commit");
    expect(await told()).toEqual(["layer.data_changed", "layer.updated"]);
  });

  it("gives up after a moment when someone locks the whole table", async () => {
    const { id } = await addUploadLayer(testDb);
    await hook();
    const owner = await connect("karta_owner");
    await owner.query("begin");
    await owner.query("lock table karta.webhook_deliveries in access exclusive mode");
    const app = await connect("karta_app");
    await app.query("update karta.layers set title = 'Goes on' where id = $1", [id]);
    await owner.query("rollback");
    const [layer] = await sql("select title from karta.layers where id = $1", [id]);
    expect(layer.title).toBe("Goes on");
  });

  it("survives many changes at once with webhooks coming and going", async () => {
    const layers = await Promise.all([1, 2, 3].map(() => addUploadLayer(testDb)));
    await hook();
    await hook();
    const churn = async () => {
      for (let i = 0; i < 15; i++) {
        const id = await hook();
        await sql("update karta.webhook_deliveries set attempts = 1 where webhook_id = $1", [id]);
        await sql("delete from karta.webhooks where id = $1", [id], "karta_app");
      }
    };
    const edits = Array.from({ length: 30 }, (_, i) =>
      ask("POST", `/layers/${layers[i % 3]?.id}/items`, {
        properties: { name: `N${i}` },
        geometry: { type: "Point", coordinates: [13, 52] },
      }),
    );
    await Promise.all([churn(), ...edits]);
    // One waiting message for each layer and webhook that stayed.
    expect(await told()).toHaveLength(6);
  });

  it("gives the runtime roles no way in", async () => {
    const functions = await sql(
      `select p.proname, p.prosecdef, p.proconfig,
         has_function_privilege('karta_app', p.oid, 'execute') as app,
         has_function_privilege('karta_worker', p.oid, 'execute') as worker
       from pg_proc p where p.pronamespace = 'karta'::regnamespace
         and p.proname ~ '^(webhook_|tell_webhooks)'`,
    );
    expect(functions).toHaveLength(8);
    for (const f of functions) {
      expect(f, f.proname).toMatchObject({ app: false, worker: false });
      expect(f.prosecdef, f.proname).toBe(f.proname !== "tell_webhooks");
      expect(f.proconfig, f.proname).toContain("search_path=pg_catalog, pg_temp");
    }
    // The worker can't put one on a table of its own.
    await expect(
      sql(
        `create table karta_data.mine (id uuid);
         create trigger t after insert on karta_data.mine
           for each row execute function karta.webhook_map_change('map.created')`,
        [],
        "karta_worker",
      ),
    ).rejects.toThrow(/permission denied for function/);
    for (const text of [
      "select * from karta.webhooks",
      "select payload from karta.webhook_deliveries",
      "insert into karta.webhook_deliveries (webhook_id, event, payload) values (gen_random_uuid(), 'x', '{}')",
      "update karta.webhook_deliveries set status = 'failed'",
    ]) {
      await expect(sql(text, [], "karta_worker"), text).rejects.toThrow(/permission denied/);
    }
  });

  it("lets the worker's cleanup delete old deliveries, and only that", async () => {
    const id = await hook();
    await sql(
      `insert into karta.webhook_deliveries (webhook_id, event, payload, status, created_at)
       select $1, status, '{}', status::karta.delivery_status, now() - make_interval(days => age)
       from unnest(array['pending', 'delivered', 'failed']) status, unnest(array[29, 31]) age`,
      [id],
    );
    // As in karta_worker/tasks/cleanup.py.
    await sql(
      `DELETE FROM karta.webhook_deliveries
       WHERE status <> 'pending' AND created_at < now() - make_interval(days => $1)`,
      [30],
      "karta_worker",
    );
    expect((await told()).sort()).toEqual(["delivered", "failed", "pending", "pending"]);
  });
});
