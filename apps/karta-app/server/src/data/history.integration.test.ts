/**
 * Restoring one feature from the edit log, and a feature's own history, through
 * /api (D-181): each kind of edit undone exactly, values JSON can't hold, what a
 * person under a row rule may learn, conflicts, replaced data, and the log.
 */
import { randomUUID } from "node:crypto";
import type { RowRule } from "@karta/job-types/row-rule";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CurrentUser } from "../auth/guard.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { allStartingStyles } from "../registry/starting-styles.js";
import { givePermission, TEST_APP_URL, testApi } from "../testing/api.js";
import { expectDocumented } from "../testing/openapi.js";
import { addPerson, addTeam, type TestTeam } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";

const WEST: RowRule = { attr: "region", op: "eq", value: "West" };

// biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
type Json = any;

describe.skipIf(!adminUrl)("restoring a feature (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let api: ReturnType<typeof testApi>;
  let editors: TestTeam;
  let ada: CurrentUser;
  let vic: CurrentUser;
  let wes: CurrentUser;
  let n = 0;

  const sql = async (text: string, params?: unknown[]): Promise<Json[]> =>
    (await testDb.query("superuser", text, params)).rows;

  /** An upload table and its layer, as vector_ingest makes them. */
  async function layer(columns: string, rows = ""): Promise<{ id: string; table: string }> {
    const table = `h_${++n}_${randomUUID().slice(0, 4)}`;
    await testDb.query(
      "karta_worker",
      `create table karta_data.${table} (karta_fid bigserial primary key, ${columns});
       ${rows.replaceAll("$T", `karta_data.${table}`)}
       grant select, insert, update, delete on karta_data.${table} to karta_app;
       grant usage on sequence karta_data.${table}_karta_fid_seq to karta_app;`,
    );
    const { rows: out } = await testDb.query(
      "karta_worker",
      `select karta.register_layer('upload', 'karta_data', $1, 'geom', null, $1, $2::jsonb, null) as id`,
      [table, JSON.stringify(allStartingStyles())],
    );
    return { id: out[0].id, table };
  }

  const schools = () =>
    layer(
      "name text, capacity integer, region text, geom geometry(Point, 4326)",
      `insert into $T (name, capacity, region, geom) values
         ('A', 100, 'West', 'SRID=4326;POINT(13.40 52.50)'),
         ('B', 200, 'East', 'SRID=4326;POINT(13.41 52.51)');`,
    );

  interface Init {
    method?: string;
    as?: CurrentUser;
    body?: unknown;
    headers?: Record<string, string>;
    key?: string;
  }
  async function send(path: string, init: Init = {}): Promise<{ status: number; body: Json }> {
    const headers = new Headers({ origin: TEST_APP_URL, ...init.headers });
    if (init.key) headers.set("authorization", `Bearer ${init.key}`);
    else headers.set("x-test-user", (init.as ?? ada).id);
    if (init.body !== undefined) headers.set("content-type", "application/json");
    const res = await api.app.request(`/api${path}`, {
      method: init.method ?? "GET",
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  }

  const etagOf = async (id: string, fid: number): Promise<string> =>
    (await send(`/layers/${id}/items/${fid}`)).body.item.etag;

  async function patch(id: string, fid: number, body: object, as = ada) {
    const res = await send(`/layers/${id}/items/${fid}`, {
      method: "PATCH",
      as,
      headers: { "if-match": await etagOf(id, fid) },
      body,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.item;
  }
  async function remove(id: string, fid: number, as = ada) {
    const headers = { "if-match": await etagOf(id, fid) };
    const res = await send(`/layers/${id}/items/${fid}`, { method: "DELETE", as, headers });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }

  const log = async (id: string): Promise<Json[]> => (await send(`/layers/${id}/edits`)).body.edits;
  const planOf = (id: string, edit: string, as = ada) =>
    send(`/layers/${id}/edits/${edit}/restore`, { as });
  const GONE = { "if-none-match": "*" };
  const restoreWith = (id: string, edit: string, headers: Record<string, string>, as = ada) =>
    send(`/layers/${id}/edits/${edit}/restore`, { method: "POST", as, headers });
  /** As the panel does it: look, then restore what was seen. */
  async function restore(id: string, edit: string, as = ada) {
    const plan = await planOf(id, edit, as);
    if (plan.status !== 200) return plan;
    expectDocumented("getLayerEditRestore", 200, plan.body);
    const { etag } = plan.body;
    const res = await restoreWith(id, edit, etag === null ? GONE : { "if-match": `"${etag}"` }, as);
    if (res.status === 200) expectDocumented("restoreLayerEdit", 200, res.body);
    return res;
  }
  const rowText = async (table: string, fid: number): Promise<string | undefined> =>
    (await sql(`select t::text as row from karta_data.${table} t where karta_fid = $1`, [fid]))[0]
      ?.row;
  const revisionOf = async (id: string) =>
    Number((await sql("select revision from karta.layers where id = $1", [id]))[0].revision);

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    editors = await addTeam(testDb, "Editors");
    const west = await addTeam(testDb, "West");
    ada = await addPerson(testDb, "Ada", "admin");
    vic = await addPerson(testDb, "Vic", "editor", [editors]);
    wes = await addPerson(testDb, "Wes", "editor", [editors, west]);
    db = createDb(testDb.urlFor("karta_app"), "5s");
    api = testApi(db);
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  it("undoes a change with the later ones, and the restore itself can be undone", async () => {
    const { id, table } = await schools();
    const first = await rowText(table, 1);
    await patch(id, 1, { properties: { name: "A2" } });
    await patch(id, 2, { properties: { name: "other" } });
    await patch(id, 1, {
      properties: { capacity: 5 },
      geometry: { type: "Point", coordinates: [1, 2] },
    });
    const third = await rowText(table, 1);
    const [, , oldest] = await log(id);
    expect(oldest).toMatchObject({ restoreBlock: null, action: "update" });

    const plan = await planOf(id, oldest.id);
    expect(plan.body).toMatchObject({
      featureId: "1",
      action: "update",
      laterEdits: 1,
      leftOut: [],
      etag: await etagOf(id, 1),
    });
    const revision = await revisionOf(id);
    const done = await restore(id, oldest.id);
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({
      item: { id: 1, properties: { name: "A", capacity: 100 } },
      revision: revision + 1,
      leftOut: [],
    });
    expect(await rowText(table, 1)).toBe(first);

    const edits = await log(id);
    expect(edits).toHaveLength(4);
    expect(edits[0]).toMatchObject({
      action: "update",
      featureId: "1",
      user: { name: "Ada" },
      before: { properties: { name: "A2", capacity: 5 } },
      after: { properties: { name: "A", capacity: 100 } },
    });
    // The same again changes nothing, and is refused.
    const again = await restore(id, oldest.id);
    expect(again).toMatchObject({ status: 409, body: { error: "nothing_to_restore" } });
    expect(await revisionOf(id)).toBe(revision + 1);

    expect((await restore(id, edits[0].id)).status).toBe(200);
    expect(await rowText(table, 1)).toBe(third);

    const audit = await sql(
      "select action, entity_type, entity_id, details from karta.audit_events where action = 'restore' order by at limit 1",
    );
    expect(audit).toEqual([
      {
        action: "restore",
        entity_type: "feature",
        entity_id: "1",
        details: { parent: { type: "layer", id }, edit: oldest.id },
      },
    ]);
  });

  it("brings a deleted feature back with its id, and removes an added one", async () => {
    const { id, table } = await schools();
    const first = await rowText(table, 1);
    await remove(id, 1);
    const [deleted] = await log(id);
    expect((await planOf(id, deleted.id)).body).toMatchObject({ action: "insert", etag: null });
    const back = await restore(id, deleted.id);
    expect(back.body.item.id).toBe(1);
    expect(await rowText(table, 1)).toBe(first);
    const [restored] = await log(id);
    expect(restored).toMatchObject({ action: "insert", featureId: "1", before: null });

    // The table's own ids go on after it.
    const added = await send(`/layers/${id}/items`, {
      method: "POST",
      body: { properties: { name: "New" }, geometry: null },
    });
    expect(added.body.item.id).toBe(3);
    const [insert] = await log(id);
    expect((await planOf(id, insert.id)).body).toMatchObject({ action: "delete" });
    const removed = await restore(id, insert.id);
    expect(removed).toMatchObject({ status: 200, body: { item: null } });
    expect(await rowText(table, 3)).toBeUndefined();
    expect((await log(id))[0]).toMatchObject({ action: "delete", featureId: "3" });
    // Added and gone: nothing is left to undo.
    expect((await restoreWith(id, insert.id, GONE)).body.error).toBe("nothing_to_restore");
  });

  it("gives back exactly what JSON would round or lose", async () => {
    const { id, table } = await layer(
      `big bigint, exact numeric, ratio double precision, small real, at timestamp, zoned timestamptz,
       day date, span interval, tags text[], doc jsonb, code char(4),
       geom geometry(MultiPolygonZM, 25833)`,
      `insert into $T (big, exact, ratio, small, at, zoned, day, span, tags, doc, code, geom) values
         (9007199254740993, 12345678901234567890.123456789, 'NaN', 0.1, '2024-02-29 12:00:00.123456',
          '2024-02-29 12:00:00.123456+07', 'infinity', '1 mon 2 days', '{a,NULL,"b c"}',
          '{"n": 12345678901234567890, "l": [1, null]}', 'ab',
          'SRID=25833;MULTIPOLYGON ZM (((391000.123456789 5820000.987654321 1.5 7, 391100 5820000 2 8, 391100 5820100 3 9, 391000.123456789 5820000.987654321 1.5 7)))'),
         (1, 'NaN', '-Infinity', 1, null, null, null, null, null, null, null, null);`,
    );
    const rows = [await rowText(table, 1), await rowText(table, 2)];
    const shape = {
      type: "Polygon",
      coordinates: [
        [
          [13.4, 52.5],
          [13.5, 52.5],
          [13.5, 52.6],
          [13.4, 52.5],
        ],
      ],
    };
    const other = {
      big: 5,
      exact: 1,
      ratio: 1,
      small: 2,
      at: null,
      zoned: null,
      day: null,
      span: null,
      tags: [],
      doc: {},
      code: "x",
    };
    for (const fid of [1, 2]) await patch(id, fid, { properties: other, geometry: shape });
    const edits = await log(id);
    expect(edits[0].before.properties.exact).toBe("NaN");
    for (const [i, fid] of [2, 1].entries()) {
      const done = await restore(id, edits[i].id);
      expect(done.body.leftOut).toEqual([]);
      expect(await rowText(table, fid)).toBe(rows[fid - 1]);
    }
    // And through a deletion.
    for (const fid of [1, 2]) {
      await remove(id, fid);
      expect((await restore(id, (await log(id))[0].id)).status).toBe(200);
      expect(await rowText(table, fid)).toBe(rows[fid - 1]);
    }
    expect(
      (
        await sql(
          "select before->'properties'->>'big' as big from karta.feature_edits where layer_id = $1 and feature_id = '1' order by created_at limit 1",
          [id],
        )
      )[0].big,
    ).toBe("9007199254740993");
  });

  it("says that a binary column does not come back with a deleted feature", async () => {
    const { id } = await layer(
      "name text, photo bytea, geom geometry(Point, 4326)",
      "insert into $T (name, photo) values ('a', '\\x01');",
    );
    await patch(id, 1, { properties: { name: "b" } });
    expect((await planOf(id, (await log(id))[0].id)).body.leftOut).toEqual([]);
    await remove(id, 1);
    expect((await restore(id, (await log(id))[0].id)).body.leftOut).toEqual(["photo"]);
  });

  it("puts back a geometry that is no longer accepted as new", async () => {
    const { id, table } = await layer(
      "name text, geom geometry(Polygon, 4326)",
      "insert into $T (name, geom) values ('bow tie', 'SRID=4326;POLYGON((0 0, 1 1, 1 0, 0 1, 0 0))');",
    );
    const first = await rowText(table, 1);
    await patch(id, 1, { geometry: null });
    expect((await restore(id, (await log(id))[0].id)).status).toBe(200);
    expect(await rowText(table, 1)).toBe(first);
  });

  it("leaves out fields that are gone or have another type, and names them", async () => {
    const { id, table } = await schools();
    await patch(id, 1, { properties: { name: "A2", capacity: 1, region: "North" } });
    const [edit] = await log(id);
    await testDb.query(
      "karta_worker",
      `alter table karta_data.${table} drop column region;
       alter table karta_data.${table} alter column capacity type text using 'n/a';
       alter table karta_data.${table} add column extra text default 'kept'`,
    );
    expect((await send(`/layers/${id}/refresh`, { method: "POST", body: {} })).status).toBe(200);
    const plan = await planOf(id, edit.id);
    expect(plan.body.leftOut.sort()).toEqual(["capacity", "region"]);
    const done = await restore(id, edit.id);
    expect(done.body.leftOut.sort()).toEqual(["capacity", "region"]);
    expect(done.body.item.properties).toMatchObject({ name: "A", capacity: "n/a", extra: "kept" });
    // The feature's own history no longer tells of the field that is gone.
    const own = await send(`/layers/${id}/items/1/edits`);
    expectDocumented("listLayerItemEdits", 200, own.body);
    expect(own.body.edits).toHaveLength(2);
    expect(JSON.stringify(own.body)).not.toContain("region");
  });

  it("leaves the columns PostgreSQL fills itself to PostgreSQL", async () => {
    const { id, table } = await layer(
      `name text, cap integer, twice integer generated always as (cap * 2) stored,
       num integer generated always as identity, geom geometry(Point, 4326)`,
      "insert into $T (name, cap) values ('a', 1), ('b', 2);",
    );
    const first = await rowText(table, 1);
    await patch(id, 1, { properties: { name: "c", cap: 5 } });
    const changed = await restore(id, (await log(id))[0].id);
    expect(changed).toMatchObject({ status: 200, body: { leftOut: [] } });
    expect(await rowText(table, 1)).toBe(first);
    await remove(id, 1);
    expect(await restore(id, (await log(id))[0].id)).toMatchObject({
      status: 200,
      body: { leftOut: [] },
    });
    expect(await rowText(table, 1)).toBe(first);
  });

  it("names a column the layer doesn't know when a deleted feature comes back", async () => {
    const { id, table } = await schools();
    await testDb.query(
      "karta_worker",
      `alter table karta_data.${table} add column extra text default 'precious',
         add column size integer generated always as (capacity * 2) stored`,
    );
    await remove(id, 1);
    const [edit] = await log(id);
    expect((await planOf(id, edit.id)).body.leftOut).toEqual(["extra"]);
    expect((await restore(id, edit.id)).body.leftOut).toEqual(["extra"]);
  });

  it("says that all an edit changed is gone from the layer", async () => {
    const { id, table } = await schools();
    await patch(id, 1, { properties: { capacity: 7 } });
    const [edit] = await log(id);
    await testDb.query("karta_worker", `alter table karta_data.${table} drop column capacity`);
    await send(`/layers/${id}/refresh`, { method: "POST", body: {} });
    const message =
      "Nothing to restore: the layer can't take back capacity, and the rest is already as it was before this edit.";
    const refusal = { status: 409, body: { error: "nothing_to_restore", message } };
    expect(await planOf(id, edit.id)).toMatchObject(refusal);
    const seen = { "if-match": await etagOf(id, 1) };
    expect(await restoreWith(id, edit.id, seen)).toMatchObject(refusal);
  });

  it("refuses in the plan when the coordinate system or the feature id was changed", async () => {
    const { id, table } = await schools();
    await patch(id, 1, { properties: { name: "A2" } });
    const [edit] = await log(id);
    await testDb.query(
      "karta_worker",
      `alter table karta_data.${table} alter column geom type geometry(Point, 3857)
         using ST_Transform(geom, 3857)`,
    );
    await sql("update karta.layers set srid = 3857 where id = $1", [id]);
    for (const res of [
      await planOf(id, edit.id),
      await restoreWith(id, edit.id, { "if-match": await etagOf(id, 1) }),
    ]) {
      expect(res).toMatchObject({ status: 409, body: { error: "srid_changed" } });
    }
    await sql("update karta.layers set feature_id_column = 'capacity' where id = $1", [id]);
    expect((await log(id))[0].restoreBlock).toBe("feature_id_changed");
    expect((await planOf(id, edit.id)).body.error).toBe("feature_id_changed");
  });

  it("says that an edit is from before restores", async () => {
    const { id } = await schools();
    await patch(id, 1, { properties: { name: "A2" } });
    // As the migration left the log.
    await sql(
      "update karta.feature_edits set source_table = null, before_geometry = null where layer_id = $1",
      [id],
    );
    const [edit] = await log(id);
    expect(edit.restoreBlock).toBe("edit_too_old");
    expect(await planOf(id, edit.id)).toMatchObject({
      status: 409,
      body: {
        error: "edit_too_old",
        message: "This edit was made before edits could be restored.",
      },
    });
  });

  it("does not call a broken reference in the table an unknown edit", async () => {
    const { id, table } = await schools();
    await patch(id, 1, { properties: { region: "North" } });
    const [edit] = await log(id);
    await sql(
      `create table karta_data.${table}_regions (name text primary key);
       insert into karta_data.${table}_regions values ('North'), ('East');
       alter table karta_data.${table} add foreign key (region)
         references karta_data.${table}_regions (name)`,
    );
    const res = await restoreWith(id, edit.id, { "if-match": await etagOf(id, 1) }).catch(
      () => undefined,
    );
    expect(res?.body.error).not.toBe("edit_not_found");
  });

  it("refuses an edit made before the data was replaced", async () => {
    const { id } = await schools();
    const other = await schools();
    await patch(id, 1, { properties: { name: "A2" } });
    const [edit] = await log(id);
    // As the swap of a re-ingest does (D-117).
    await sql("delete from karta.layers where id = $1", [other.id]);
    await sql("update karta.layers set source_table = $2 where id = $1", [id, other.table]);
    const same = await log(id);
    expect(same).toHaveLength(1);
    expect(same[0].restoreBlock).toBe("data_replaced");
    for (const res of [
      await planOf(id, edit.id),
      await restoreWith(id, edit.id, { "if-match": await etagOf(id, 1) }),
    ]) {
      expect(res).toMatchObject({
        status: 409,
        body: {
          error: "data_replaced",
          message: "The layer's data was replaced after this edit, so it can't be restored.",
        },
      });
    }
    // Feature 1 is another one now, with no history of its own.
    expect((await send(`/layers/${id}/items/1/edits`)).body.edits).toEqual([]);
    expect(await rowText(other.table, 1)).toContain("A");
  });

  it("refuses while the data is being replaced, but still shows the history", async () => {
    const { id } = await schools();
    await patch(id, 1, { properties: { name: "A2" } });
    const [edit] = await log(id);
    await sql(
      "insert into karta.jobs (type, status, payload, layer_id) values ('vector_ingest', 'queued', '{}', $1)",
      [id],
    );
    expect((await planOf(id, edit.id)).body.error).toBe("replace_active");
    expect((await restoreWith(id, edit.id, GONE)).body.error).toBe("replace_active");
    expect((await send(`/layers/${id}/items/1/edits`)).body.edits).toHaveLength(1);
  });

  it("lets one of two people restore at once", async () => {
    const { id } = await schools();
    await patch(id, 1, { properties: { name: "A2" } });
    await patch(id, 1, { properties: { name: "A3" } });
    const [later, earlier] = await log(id);
    const seen = { "if-match": await etagOf(id, 1) };
    const both = await Promise.all([
      restoreWith(id, later.id, seen),
      restoreWith(id, earlier.id, seen),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 412]);
    const lost = both.find((r) => r.status === 412);
    expect(lost?.body).toMatchObject({ error: "edit_conflict", current: { id: 1 } });

    await remove(id, 2);
    const [gone] = await log(id);
    const back = await Promise.all([0, 1].map(() => restoreWith(id, gone.id, GONE)));
    expect(back.map((r) => r.status).sort()).toEqual([200, 412]);
    // One must say what they saw.
    expect((await restoreWith(id, gone.id, {})).body.error).toBe("etag_required");
  });

  it("doesn't restore another layer's edit, or one that isn't there", async () => {
    const [a, b] = [await schools(), await schools()];
    await patch(a.id, 1, { properties: { name: "A2" } });
    const [edit] = await log(a.id);
    for (const edits of [edit.id, randomUUID(), "nope"]) {
      expect((await planOf(b.id, edits)).body.error).toBe("edit_not_found");
      expect((await restoreWith(b.id, edits, GONE)).body.error).toBe("edit_not_found");
    }
  });

  it("restores with a write key, not with one that reads", async () => {
    const { id } = await schools();
    await givePermission(testDb, editors.id, id, ["read", "write"]);
    await patch(id, 1, { properties: { name: "A2" } });
    const [edit] = await log(id);
    const headers = { "if-match": await etagOf(id, 1) };
    const keyOf = async (access: "read" | "write") =>
      (
        await api.apiKeys.createPersonalKey(
          { name: access, access, expiresAt: new Date(Date.now() + 86_400_000) },
          vic.id,
        )
      ).secret;
    const path = `/layers/${id}/edits/${edit.id}/restore`;
    const refused = await send(path, { method: "POST", key: await keyOf("read"), headers });
    expect(refused.body.error).toBe("key_read_only");
    const done = await send(path, { method: "POST", key: await keyOf("write"), headers });
    expect(done).toMatchObject({ status: 200, body: { item: { properties: { name: "A" } } } });
    const [restored, edited] = await log(id);
    expect(restored.user.name).toBe("Vic");
    // The log names the key (D-173), a session's edit none.
    expect(restored.key).toEqual({
      name: "write",
      prefix: expect.stringMatching(/^[a-z2-7]{10}$/),
    });
    expect(edited.key).toBeNull();
    // Who only edits sees names here, neither an address nor a key's prefix.
    const own = await send(`/layers/${id}/items/1/edits`, { as: vic });
    expectDocumented("listLayerItemEdits", 200, own.body);
    expect(own.body.edits[0]).toMatchObject({
      user: { id: vic.id, name: "Vic" },
      key: { name: "write" },
    });
    expect(own.body.edits[0].key).toEqual({ name: "write" });
    // And keeps the name when the key is gone.
    await sql("delete from karta.api_keys");
    expect((await log(id))[0].key.name).toBe("write");
  });

  it("purges or rebuilds as any edit does", async () => {
    const { id } = await schools();
    await patch(id, 1, { properties: { name: "A2" } });
    await sql(
      "update karta.layers set mode = 'cached', cache_max_age_seconds = 3600 where id = $1",
      [id],
    );
    expect((await restore(id, (await log(id))[0].id)).status).toBe(200);
    const jobs = await sql("select type from karta.jobs where layer_id = $1", [id]);
    expect(jobs).toEqual([{ type: "tile_cache_purge" }]);
  });

  describe("under a row rule", () => {
    const own = (id: string, fid: number, as = vic) =>
      send(`/layers/${id}/items/${fid}/edits`, { as });

    it("shows only edits whose every value they read, and names people without addresses", async () => {
      const { id } = await schools();
      await givePermission(testDb, editors.id, id, ["read", "write"], WEST);
      await patch(id, 2, { properties: { name: "secret" } });
      await patch(id, 2, { properties: { region: "West" } });
      await patch(id, 2, { properties: { name: "open" } });
      const mine = await own(id, 2);
      expectDocumented("listLayerItemEdits", 200, mine.body);
      expect(mine.body.edits).toHaveLength(1);
      expect(mine.body.edits[0]).toMatchObject({
        user: { id: ada.id, name: "Ada" },
        before: { properties: { name: "secret", region: "West" } },
        restoreBlock: null,
      });
      expect(JSON.stringify(mine.body)).not.toContain("East");
      expect(JSON.stringify(mine.body)).not.toContain("@");

      // The edits from the hidden time look like ones that never were.
      const [, moved, hidden] = await log(id);
      const unknown = await planOf(id, randomUUID(), vic);
      for (const edit of [moved, hidden]) {
        const plan = await planOf(id, edit.id, vic);
        expect(plan.status).toBe(unknown.status);
        expect(plan.body.error).toBe("edit_not_found");
        const post = await restoreWith(id, edit.id, { "if-match": await etagOf(id, 2) }, vic);
        expect(post.body).toEqual(plan.body);
      }
      // All of them, for who reads the whole layer.
      expect((await own(id, 2, ada)).body.edits).toHaveLength(3);
    });

    it("counts only the later edits they can see", async () => {
      const { id } = await schools();
      await givePermission(testDb, editors.id, id, ["read", "write"], WEST);
      await patch(id, 1, { properties: { name: "A2" } });
      await patch(id, 1, { properties: { region: "East" } });
      await patch(id, 1, { properties: { region: "West" } });
      await patch(id, 1, { properties: { name: "A3" } });
      const first = (await log(id))[3];
      expect((await planOf(id, first.id, vic)).body.laterEdits).toBe(1);
      expect((await planOf(id, first.id)).body.laterEdits).toBe(3);
      expect((await restore(id, first.id, vic)).status).toBe(200);
    });

    it("answers a feature moved out of their rows as one someone deleted", async () => {
      const { id } = await schools();
      await givePermission(testDb, editors.id, id, ["read", "write"], WEST);
      await sql(
        `insert into karta_data.${(await sql("select source_table from karta.layers where id = $1", [id]))[0].source_table} (name, region) values ('C', 'West')`,
      );
      await patch(id, 1, { properties: { name: "A2" } });
      await patch(id, 3, { properties: { name: "C2" } });
      const [ofThree, ofOne] = await log(id);
      await patch(id, 1, { properties: { region: "East" } });
      await remove(id, 3);
      for (const headers of [GONE, { "if-match": "stale" }, { "if-match": await etagOf(id, 1) }]) {
        const moved = await restoreWith(id, ofOne.id, headers, vic);
        const deleted = await restoreWith(id, ofThree.id, headers, vic);
        expect(moved).toEqual(deleted);
        expect(moved).toMatchObject({ status: 412, body: { current: null } });
      }
      expect(await planOf(id, ofOne.id, vic)).toEqual(await planOf(id, ofThree.id, vic));
      const [moved, deleted, never] = [await own(id, 1), await own(id, 3), await own(id, 99)];
      expect([moved.status, moved.body.error]).toEqual([404, "item_not_found"]);
      expect([deleted.status, deleted.body.error]).toEqual([404, "item_not_found"]);
      expect([never.status, never.body.error]).toEqual([404, "item_not_found"]);
    });

    it("brings back what they deleted themselves", async () => {
      const { id, table } = await schools();
      await givePermission(testDb, editors.id, id, ["read", "write"], WEST);
      const first = await rowText(table, 1);
      await remove(id, 1, vic);
      const mine = await own(id, 1);
      expect(mine.body.edits).toHaveLength(1);
      expect((await own(id, 1, wes)).status).toBe(404);
      expect((await restore(id, mine.body.edits[0].id, wes)).status).toBe(412);
      expect((await restore(id, mine.body.edits[0].id, vic)).status).toBe(200);
      expect(await rowText(table, 1)).toBe(first);
    });

    const area = (x: number, [south, north] = [52, 53], width = 1): RowRule => ({
      op: "intersects",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [x, south as number],
            [x + width, south as number],
            [x + width, north as number],
            [x, north as number],
            [x, south as number],
          ],
        ],
      },
    });

    it.each([4326, 25833])("judges an area on the logged geometry (SRID %i)", async (srid) => {
      const { id, table } = await layer(
        `name text, geom geometry(Point, ${srid})`,
        `insert into $T (name, geom) values
           ('in', ST_Transform('SRID=4326;POINT(13.4 52.5)'::geometry, ${srid})), ('none', null);`,
      );
      await givePermission(testDb, editors.id, id, ["read", "write"], area(13));
      const first = await rowText(table, 1);
      await patch(id, 1, { properties: { name: "changed" } }, vic);
      expect((await own(id, 1)).body.edits).toHaveLength(1);
      await remove(id, 1, vic);
      expect((await own(id, 1)).body.edits).toHaveLength(2);
      const [gone, change] = await log(id);
      expect((await restore(id, gone.id, vic)).status).toBe(200);
      expect((await restore(id, change.id, vic)).status).toBe(200);
      expect(await rowText(table, 1)).toBe(first);

      // Moved in from outside, or from no geometry at all: that state stays hidden.
      const inside = { type: "Point", coordinates: [13.5, 52.5] };
      await patch(id, 1, { geometry: { type: "Point", coordinates: [20, 52.5] } });
      await patch(id, 1, { geometry: inside });
      await patch(id, 2, { geometry: inside });
      const [fromNone, back, away] = await log(id);
      for (const edit of [fromNone, back, away]) {
        expect((await planOf(id, edit.id, vic)).body.error).toBe("edit_not_found");
      }
      expect((await own(id, 2)).body.edits).toEqual([]);
      expect((await own(id, 1)).body.edits).toHaveLength(4);
    });

    it("judges the exact geometry after an edit, not the rounded one", async () => {
      const { id } = await schools();
      // The area ends at 13.4; the feature goes 3 mm past it.
      await givePermission(testDb, editors.id, id, ["read", "write"], area(12.4));
      const at = (x: number) => ({ geometry: { type: "Point", coordinates: [x, 52.5] } });
      await patch(id, 1, at(13.3));
      await patch(id, 1, { ...at(13.40000004), properties: { name: "outside" } });
      expect((await send(`/layers/${id}/items/1`, { as: vic })).status).toBe(404);
      await patch(id, 1, at(13.3));
      const mine = await own(id, 1);
      expect(mine.body.edits).toHaveLength(1);
      expect(JSON.stringify(mine.body)).not.toContain("outside");
    });

    it("judges a box over the dateline as the table holds it", async () => {
      const { id, table } = await layer(
        "name text, geom geometry(Polygon, 3857)",
        `insert into $T (name, geom)
           values ('over', ST_MakeEnvelope(20000000, -2000000, 20100000, -1900000, 3857));`,
      );
      await givePermission(testDb, editors.id, id, ["read", "write"], area(0, [-20, -15], 3));
      expect((await send(`/layers/${id}/items/1`, { as: vic })).status).toBe(404);
      await patch(id, 1, { properties: { name: "hidden" } });
      // Judged on the state after it alone, as for an added feature.
      await sql(
        "update karta.feature_edits set action = 'insert', before = null, before_geometry = null where layer_id = $1",
        [id],
      );
      await sql(
        `update karta_data.${table} set geom = ST_MakeEnvelope(100000, -2000000, 200000, -1900000, 3857)`,
      );
      expect(await own(id, 1)).toMatchObject({ status: 200, body: { edits: [] } });
    });

    it("hides an edit whose shape is in another coordinate system, and keeps the rest", async () => {
      const { id } = await schools();
      await givePermission(testDb, editors.id, id, ["read", "write"], area(13));
      await patch(id, 1, { properties: { name: "A2" } });
      await patch(id, 1, { properties: { name: "A3" } });
      const [, first] = await log(id);
      // One that PostGIS can't bring to the layer's.
      await sql(
        `update karta.feature_edits
           set after_geometry = ST_AsEWKB(ST_SetSRID(ST_MakePoint(1e30, 1e30), 25833)) where id = $1`,
        [first.id],
      );
      expect((await own(id, 1)).body.edits).toHaveLength(1);
    });

    it("tells who may not have edited a gone feature no more than that", async () => {
      const { id } = await schools();
      await givePermission(testDb, editors.id, id, ["read", "write"], WEST);
      await sql("update karta.layers set visibility = 'public' where id = $1", [id]);
      await patch(id, 2, { properties: { name: "B2" } });
      await remove(id, 1);
      await remove(id, 2);
      const [east, west] = await log(id);
      expect(await own(id, 2)).toMatchObject({ status: 403, body: { error: "row_not_editable" } });
      expect((await planOf(id, east.id, vic)).body.error).toBe("row_not_editable");
      expect((await restoreWith(id, east.id, GONE, vic)).body.error).toBe("row_not_editable");
      expect((await own(id, 99)).status).toBe(404);
      expect((await own(id, 1)).body.edits).toHaveLength(1);
      expect((await restore(id, west.id, vic)).status).toBe(200);
    });

    it("needs write on what is there and on what comes back", async () => {
      const { id } = await schools();
      // Reads all, edits only the West (D-166).
      await givePermission(testDb, editors.id, id, ["read", "write"], WEST);
      const [{ id: west }] = await sql("select id from karta.teams where name = 'West'");
      await givePermission(testDb, west, id, ["read"]);
      await patch(id, 1, { properties: { region: "East" } });
      const [away] = await log(id);
      expect((await planOf(id, away.id, wes)).body.error).toBe("row_not_editable");
      expect((await own(id, 1, wes)).body.error).toBe("row_not_editable");
      expect(
        (await restoreWith(id, away.id, { "if-match": await etagOf(id, 1) }, wes)).body.error,
      ).toBe("row_not_editable");
      await patch(id, 2, { properties: { region: "West" } });
      const [into] = await log(id);
      const out = await restore(id, into.id, wes);
      expect(out).toMatchObject({ status: 403, body: { error: "out_of_scope" } });
      expect((await send(`/layers/${id}/items/2`)).body.item.properties.region).toBe("West");
    });
  });

  it("is refused to who only reads, and to who can't", async () => {
    const { id } = await schools();
    await patch(id, 1, { properties: { name: "A2" } });
    const [edit] = await log(id);
    const all = async () => [
      (await planOf(id, edit.id, vic)).body.error,
      (await restoreWith(id, edit.id, GONE, vic)).body.error,
      (await send(`/layers/${id}/items/1/edits`, { as: vic })).body.error,
    ];
    expect(new Set(await all())).toEqual(new Set(["layer_not_found"]));
    await givePermission(testDb, editors.id, id, ["read"]);
    expect(new Set(await all())).toEqual(new Set(["write_required"]));
  });

  it("lets the worker delete old edits, and never change who made one or when", async () => {
    const { id } = await schools();
    await patch(id, 1, { properties: { name: "A2" } });
    await sql(
      "update karta.feature_edits set created_at = now() - interval '400 days' where layer_id = $1",
      [id],
    );
    await testDb.query(
      "karta_worker",
      "delete from karta.feature_edits where created_at < now() - make_interval(days => 365)",
    );
    expect(await log(id)).toEqual([]);
    await expect(
      testDb.query("karta_worker", "update karta.feature_edits set user_id = null"),
    ).rejects.toThrow(/permission denied/);
  });

  it("puts back values that break today's rules (D-180)", async () => {
    const { id } = await schools();
    await patch(id, 1, { properties: { capacity: 500 } });
    const [edit] = await log(id);
    const rules = { min: 400, required: true };
    await send(`/layers/${id}`, {
      method: "PATCH",
      body: { fields: [{ name: "capacity", rules }] },
    });
    const done = await restore(id, edit.id);
    expect(done).toMatchObject({ status: 200, body: { item: { properties: { capacity: 100 } } } });
    const refused = await send(`/layers/${id}/items/1`, {
      method: "PATCH",
      headers: { "if-match": await etagOf(id, 1) },
      body: { properties: { capacity: 101 } },
    });
    expect(refused).toMatchObject({ status: 422, body: { error: "rules_broken" } });
  });
});
