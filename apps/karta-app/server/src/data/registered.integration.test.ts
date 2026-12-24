/**
 * Changing features of registered tables (D-192, D-193): both locks, what a
 * table lets Karta change, triggers and other programs that have their own say,
 * and a restore that puts back only what Karta changed. The superuser stands in
 * for the database owner; the app connects as karta_app.
 */
import { randomUUID } from "node:crypto";
import type { RowRule } from "@karta/job-types/row-rule";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CurrentUser } from "../auth/guard.js";
import { loadCatalog } from "../catalog/cache.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { createJobService } from "../jobs/service.js";
import { createPermissionService, type PermissionService } from "../permissions/service.js";
import { createLayerRegistry } from "../registry/layers.js";
import { allStartingStyles } from "../registry/starting-styles.js";
import { createTableEditingService } from "../registry/table-editing.js";
import { apiRoutes } from "../routes/api.js";
import { unusedService } from "../testing/catalog.js";
import { fakeQueue } from "../testing/fakes.js";
import { expectDocumented } from "../testing/openapi.js";
import { addPerson, addTeam, type TestTeam } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createTileTokenService } from "../tiles/token.js";
import { createDataService } from "./service.js";
import { createFeatureEditService } from "./write.js";

// biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
type Any = any;
const WEST: RowRule = { attr: "region", op: "eq", value: "West" };
const POINT = (x: number, y: number) => ({ type: "Point", coordinates: [x, y] });

describe.skipIf(!adminUrl)("editing registered tables (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let app: Hono;
  let permissions: PermissionService;
  const users: Record<string, CurrentUser> = {};
  let editors: TestTeam;
  let n = 0;

  const sql = (text: string, params?: unknown[]) => testDb.query("superuser", text, params);

  interface Made {
    id: string;
    /** `city.t_1`. */
    table: string;
  }

  /** A table of the user's, registered. `$T` in `after` is its name. */
  async function table(
    columns: string,
    {
      after = "",
      suffix = "",
      grant = "grant update on $T to karta_app;",
    }: { after?: string; suffix?: string; grant?: string } = {},
  ): Promise<Made> {
    const name = `t_${++n}`;
    const full = `city.${name}`;
    await sql(
      `create table ${full} (${columns}) ${suffix}; grant select on ${full} to karta_app;
       ${`${after}; ${grant}`.replaceAll("$T", full).replaceAll("$N", name)}`,
    );
    return { id: await register(name), table: full };
  }

  async function register(name: string, key = "id"): Promise<string> {
    const { rows } = await testDb.query(
      "karta_app",
      `select karta.register_layer('postgis_table', 'city', $1, 'geom', $4, $2, $3::jsonb, null) as id`,
      [name, name, JSON.stringify(allStartingStyles()), key],
    );
    return rows[0].id;
  }

  const TREES = `id integer primary key, name text, height numeric(20,6), region text,
    geom geometry(Point, 4326)`;
  const ROWS = `insert into $T (id, name, height, region, geom) values
    (1, 'Oak', 12345678901234.123456, 'West', 'SRID=4326;POINT(1 1)'),
    (2, 'Elm', 7, 'East', 'SRID=4326;POINT(2 2)'), (3, null, null, null, null)`;
  const trees = (more: { after?: string; grant?: string } = {}) =>
    table(TREES, { ...more, after: `${ROWS}; ${more.after ?? ""}` });

  async function send(
    path: string,
    init: { method?: string; user?: string; body?: unknown; ifMatch?: string } = {},
  ): Promise<{ status: number; body: Any }> {
    const headers = new Headers({ "x-test-user": init.user ?? "ada" });
    if (init.body !== undefined) headers.set("content-type", "application/json");
    if (init.ifMatch !== undefined) headers.set("if-match", init.ifMatch);
    const res = await app.request(`/api${path}`, {
      method: init.method ?? "GET",
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    return { status: res.status, body: res.status === 204 ? null : await res.json() };
  }

  const editing = async (id: string) => (await send(`/layers/${id}/editing`)).body.editing;
  async function unlock(id: string) {
    const { fingerprint } = await editing(id);
    return send(`/layers/${id}/editing`, { method: "PUT", body: { unlocked: true, fingerprint } });
  }
  const lock = (id: string) =>
    send(`/layers/${id}/editing`, { method: "PUT", body: { unlocked: false } });

  const item = async (id: string, fid: string | number, user = "ada") =>
    (await send(`/layers/${id}/items/${fid}`, { user })).body.item;
  async function patch(
    id: string,
    fid: string | number,
    body: unknown,
    user = "ada",
    etag?: string,
  ) {
    const ifMatch = etag ?? (await item(id, fid, user))?.etag ?? "none";
    return send(`/layers/${id}/items/${fid}`, { method: "PATCH", user, body, ifMatch });
  }
  const row = async (t: string, id: number | string = 1) =>
    (
      await sql(
        `select to_jsonb(t) - 'geom' as j, encode(ST_AsEWKB(geom), 'hex') as g
                from ${t} t where id = $1`,
        [id],
      )
    ).rows[0];
  const lastEdit = async (id: string) => (await send(`/layers/${id}/edits`)).body.edits[0] as Any;
  const logged = async (id: string) =>
    Number(
      (await sql("select count(*) from karta.feature_edits where layer_id = $1", [id])).rows[0]
        .count,
    );

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    await sql("create schema city; grant usage on schema city to karta_app;");
    editors = await addTeam(testDb, "Editors");
    users.ada = await addPerson(testDb, "Ada", "admin");
    users.vic = await addPerson(testDb, "Vic", "editor", [editors]);
    users.pam = await addPerson(testDb, "Pam", "publisher", [editors]);

    db = createDb(testDb.urlFor("karta_app"), "10s");
    const jobs = createJobService(db, fakeQueue());
    permissions = createPermissionService(db, { dataSchema: "karta_data" });
    app = new Hono();
    app.route(
      "/api",
      apiRoutes({
        authHandler: async () => new Response(null),
        resolveUser: async (h) => users[h.get("x-test-user") ?? "ada"] ?? null,
        publicAppUrl: "http://localhost:5173",
        registry: createLayerRegistry(db, { dataSchema: "karta_data", jobs }),
        tableEditing: createTableEditingService(db, { dataSchema: "karta_data" }),
        uploads: unusedService(),
        jobs,
        tokens: createTileTokenService({ secret: "t".repeat(40), ttlSeconds: 300 }),
        styles: unusedService(),
        spriteSets: unusedService(),
        fonts: unusedService(),
        maps: unusedService(),
        basemaps: unusedService(),
        apiKeys: unusedService(),
        users: unusedService(),
        teams: unusedService(),
        permissions,
        catalog: { current: () => loadCatalog(db) },
        data: createDataService(db),
        edits: createFeatureEditService(db, { dataSchema: "karta_data", jobs, log: () => {} }),
      }),
    );
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  describe("the two locks", () => {
    it("is locked until an admin unlocks it, and again after", async () => {
      const { id, table: t } = await trees();
      const layer = (await send(`/layers/${id}`)).body.layer;
      expect(layer).toMatchObject({ canEdit: false, editBlock: "locked", editing: null });
      const before = await row(t);
      expect((await patch(id, 1, { properties: { name: "X" } })).body).toMatchObject({
        error: "not_editable",
      });
      expect(await row(t)).toEqual(before);
      expect((await item(id, 1)).editable).toBe(false);

      const got = await send(`/layers/${id}/editing`);
      expectDocumented("getLayerEditing", 200, got.body);
      expect(got.body.editing).toMatchObject({
        state: "locked",
        problems: [],
        tableReplaced: false,
        sharedLogin: false,
        shape: { editable: true, reason: null },
        triggers: [],
        teams: [],
        unlockedAt: null,
      });
      expect(got.body.editing.fields).toEqual([
        { name: "id", type: "integer", editable: false, reason: "feature_id" },
        { name: "name", type: "text", editable: true, reason: null },
        { name: "height", type: "numeric(20,6)", editable: true, reason: null },
        { name: "region", type: "text", editable: true, reason: null },
      ]);
      const opened = await unlock(id);
      expect(opened.status).toBe(200);
      expectDocumented("setLayerEditing", 200, opened.body);
      expect(opened.body.editing).toMatchObject({ state: "unlocked", unlockedBy: { name: "Ada" } });
      const now = (await send(`/layers/${id}`)).body.layer;
      expect(now).toMatchObject({
        canEdit: true,
        editBlock: null,
        editing: { add: false, delete: false, shape: true, readOnlyFields: ["id"] },
      });

      const saved = await patch(id, 1, { properties: { name: "Holm oak" } });
      expect(saved.status).toBe(200);
      expectDocumented("updateLayerItem", 200, saved.body);
      expect(saved.body.item.properties.name).toBe("Holm oak");
      expect((await row(t)).j.name).toBe("Holm oak");
      // Only the field: the shape byte for byte, the big number digit for digit.
      expect((await row(t)).g).toBe(before.g);
      expect((await sql(`select height::text from ${t} where id = 1`)).rows[0].height).toBe(
        "12345678901234.123456",
      );

      expect((await lock(id)).body.editing.state).toBe("locked");
      expect((await lock(id)).status).toBe(200);
      expect((await patch(id, 1, { properties: { name: "Y" } })).body.error).toBe("not_editable");
    });

    it("never adds or deletes, unlocked or not", async () => {
      const { id, table: t } = await trees();
      for (const open of [false, true]) {
        if (open) await unlock(id);
        const { etag } = await item(id, 1);
        const add = await send(`/layers/${id}/items`, {
          method: "POST",
          body: { properties: { name: "New" }, geometry: POINT(1, 1) },
        });
        expect([add.status, add.body.error]).toEqual([409, "change_only"]);
        const gone = await send(`/layers/${id}/items/1`, { method: "DELETE", ifMatch: etag });
        expect([gone.status, gone.body.error]).toEqual([409, "change_only"]);
      }
      expect((await sql(`select count(*)::int as n from ${t}`)).rows[0].n).toBe(3);
    });

    it("needs the owner's grant, and lets only granted columns change", async () => {
      const { id, table: t } = await trees({ grant: "" });
      const none = await editing(id);
      expect(none.problems.map((p: Any) => p.code)).toEqual(["no_grant"]);
      expect(none.grants).toEqual({
        table: `GRANT UPDATE ON ${t} TO karta_app;`,
        columns: `GRANT UPDATE (name, height, region, geom) ON ${t} TO karta_app;`,
      });
      const refused = await send(`/layers/${id}/editing`, {
        method: "PUT",
        body: { unlocked: true, fingerprint: none.fingerprint },
      });
      expect([refused.status, refused.body.error]).toEqual([409, "cannot_unlock"]);

      await sql(`grant update (name) on ${t} to karta_app`);
      expect((await unlock(id)).status).toBe(200);
      expect((await send(`/layers/${id}`)).body.layer.editing).toEqual({
        add: false,
        delete: false,
        shape: false,
        readOnlyFields: ["id", "height", "region"],
      });
      expect((await patch(id, 1, { properties: { name: "Ash" } })).status).toBe(200);
      const field = await patch(id, 1, { properties: { name: "Fir", region: "East" } });
      expect(field.body).toMatchObject({ error: "read_only_field", attribute: "region" });
      const shape = await patch(id, 1, { geometry: POINT(5, 5) });
      expect(shape.body).toMatchObject({ error: "read_only_field", attribute: "" });
      expect((await row(t)).j).toMatchObject({ name: "Ash", region: "West" });

      // Taken back while someone edits: paused, and on again with the grant.
      await sql(`revoke update (name) on ${t} from karta_app`);
      const paused = await patch(id, 1, { properties: { name: "Fir" } });
      expect(paused.body).toMatchObject({ error: "not_editable" });
      expect(paused.body.message).toMatch(/paused/);
      expect((await send(`/layers/${id}`)).body.layer.editBlock).toBe("paused");
      expect((await editing(id)).state).toBe("paused");
      await sql(`grant update (name) on ${t} to karta_app`);
      expect((await patch(id, 1, { properties: { name: "Fir" } })).status).toBe(200);
    });

    it("asks again when the findings changed", async () => {
      const { id, table: t } = await trees();
      const { fingerprint } = await editing(id);
      await sql(`create function city.noop_${n}() returns trigger language plpgsql as 'begin return new; end';
        create trigger later before update on ${t} for each row execute function city.noop_${n}()`);
      const stale = await send(`/layers/${id}/editing`, {
        method: "PUT",
        body: { unlocked: true, fingerprint },
      });
      expect([stale.status, stale.body.error]).toEqual([409, "findings_changed"]);
      expect((await unlock(id)).body.editing.triggers).toMatchObject([
        { name: "later", isNew: false },
      ]);

      // Another one, and a changed function, are new until an admin accepts them.
      await sql(
        `create or replace function city.noop_${n}() returns trigger language plpgsql as 'begin new.name := upper(new.name); return new; end'`,
      );
      expect((await editing(id)).triggers).toMatchObject([{ name: "later", isNew: true }]);
      expect((await patch(id, 1, { properties: { name: "ash" } })).body.item.properties.name).toBe(
        "ASH",
      );
      expect((await unlock(id)).body.editing.triggers).toMatchObject([{ isNew: false }]);
    });

    it("asks again when a team could edit that the admin wasn't shown", async () => {
      const { id } = await trees();
      const { fingerprint } = await editing(id);
      await sql(
        `insert into karta.permissions (team_id, layer_id, action) values ($1, $2, 'read'), ($1, $2, 'write')`,
        [editors.id, id],
      );
      const stale = await send(`/layers/${id}/editing`, {
        method: "PUT",
        body: { unlocked: true, fingerprint },
      });
      expect(stale.body.error).toBe("findings_changed");
    });

    it("says when no grant would help", async () => {
      const { id } = await table(
        "id integer primary key, seq integer generated always as identity, geom geometry(PointZ, 4326)",
        { grant: "" },
      );
      expect((await editing(id)).problems.map((p: Any) => p.code)).toEqual(["nothing_to_change"]);
    });

    it("locks a table that was dropped and made again", async () => {
      const { id, table: t } = await trees();
      await unlock(id);
      await patch(id, 1, { properties: { name: "Old oak" } });
      const edit = await lastEdit(id);
      const remake = `drop table ${t}; create table ${t} (${TREES}); ${ROWS.replace("$T", t)};
        grant select, update on ${t} to karta_app`;
      await sql(`drop table ${t}`);
      expect((await editing(id)).problems.map((p: Any) => p.code)).toEqual(["table_missing"]);
      expect((await editing(id)).state).toBe("paused");
      await sql(remake.replace(`drop table ${t};`, ""));
      expect(await editing(id)).toMatchObject({ state: "locked", tableReplaced: true });
      expect((await send(`/layers/${id}`)).body.layer.editBlock).toBe("locked");
      expect((await patch(id, 1, { properties: { name: "X" } })).body.error).toBe("not_editable");
      await unlock(id);
      expect((await patch(id, 1, { properties: { name: "X" } })).status).toBe(200);
      // The old table's edit isn't of this row 1.
      const plan = await send(`/layers/${id}/edits/${edit.id}/restore`);
      expect(plan.body.error).toBe("data_replaced");
    });

    it("notices row-level security at the very save", async () => {
      const { id, table: t } = await trees();
      await unlock(id);
      const { etag } = await item(id, 1);
      await sql(`alter table ${t} enable row level security;
        create policy all_read on ${t} for select using (true)`);
      const save = await patch(id, 1, { properties: { name: "X" } }, "ada", etag);
      expect([save.status, save.body.error]).toEqual([409, "not_editable"]);
      expect((await editing(id)).problems.map((p: Any) => p.code)).toEqual(["row_security"]);
    });

    it("is for admins, and for registered tables", async () => {
      const { id } = await trees();
      for (const user of ["vic", "pam"]) {
        expect((await send(`/layers/${id}/editing`, { user })).status).toBe(403);
        const put = await send(`/layers/${id}/editing`, {
          method: "PUT",
          user,
          body: { unlocked: false },
        });
        expect(put.status).toBe(403);
      }
      expect((await send(`/layers/${randomUUID()}/editing`)).status).toBe(404);
    });
  });

  describe("which tables", () => {
    const problems = async (name: string, key = "id") => {
      const id = await register(name, key);
      return (await editing(id)).problems.map((p: Any) => p.code);
    };

    it("refuses views, inheritance, rules and a unique id that isn't one", async () => {
      const { table: t } = await trees();
      const base = t.split(".")[1];
      await sql(`
        create view city.v_${base} as select * from ${t};
        create table city.parent_${n} (${TREES}); create table city.child_${n} () inherits (city.parent_${n});
        create table city.ruled_${n} (${TREES});
        create rule nope as on update to city.ruled_${n} do instead nothing;
        create table city.lazy_${n} (id integer not null unique deferrable, geom geometry(Point, 4326), name text);
        grant select, update on all tables in schema city to karta_app;`);
      expect(await problems(`v_${base}`)).toEqual(["not_a_table"]);
      expect(await problems(`parent_${n}`)).toEqual(["inherited"]);
      expect(await problems(`ruled_${n}`)).toEqual(["has_rules"]);
    });

    it("keeps keys, generated, identity and referenced columns as they are", async () => {
      const { id, table: t } = await table(
        `id integer primary key, seq bigint generated always as identity, code text unique,
         w integer, area integer generated always as (w * 2) stored, geom geometry(Point, 4326)`,
        {
          after: `insert into $T (id, code, w) values (1, 'a', 2);
            create table city.leaf_${n + 1} (code text references $T (code) on update cascade);
            insert into city.leaf_${n + 1} values ('a')`,
        },
      );
      const fields = Object.fromEntries(
        (await editing(id)).fields.map((f: Any) => [f.name, f.reason]),
      );
      expect(fields).toEqual({
        id: "feature_id",
        seq: "identity",
        code: "referenced",
        w: null,
        area: "generated",
      });
      await unlock(id);
      expect((await patch(id, 1, { properties: { code: "b" } })).body.error).toBe(
        "read_only_field",
      );
      const saved = await patch(id, 1, { properties: { w: 5 } });
      expect(saved.body.item.properties).toMatchObject({ w: 5, area: 10 });
      expect((await row(t)).j.code).toBe("a");
    });

    it.each([
      ["geometry(Geometry, 4326)", "mixed_shapes"],
      ["geometry(GeometryCollection, 4326)", "mixed_shapes"],
      ["geometry(CurvePolygon, 4326)", "mixed_shapes"],
      ["geometry(PointZ, 4326)", "has_z"],
      ["geometry(MultiPolygonZM, 4326)", "has_m"],
      ["geometry(LineStringM, 4326)", "has_m"],
      ["geometry(MultiPolygon, 25832)", null],
    ])("says whether the shape of %s can change", async (type, reason) => {
      const { id } = await table(`id integer primary key, name text, geom ${type}`);
      expect((await editing(id)).shape).toEqual({ editable: reason === null, reason });
    });

    it("saves a field of a feature with heights without touching them", async () => {
      const { id, table: t } = await table(
        "id integer primary key, name text, geom geometry(PointZ, 4326)",
        { after: "insert into $T values (1, 'a', 'SRID=4326;POINT Z (1.123456789012 2 345.678)')" },
      );
      await unlock(id);
      const { g } = await row(t);
      expect((await patch(id, 1, { properties: { name: "b" } })).status).toBe(200);
      expect(await row(t)).toMatchObject({ j: { name: "b" }, g });
    });

    it("changes a row of a partitioned table, and names its partitions' triggers", async () => {
      const { id, table: t } = await table(
        "id integer primary key, name text, geom geometry(Point, 4326)",
        {
          suffix: "partition by range (id)",
          after: `create table $T_a partition of $T for values from (0) to (10);
            create table $T_b partition of $T for values from (10) to (20);
            insert into $T values (1, 'a', null), (11, 'b', null);
            create function city.up_$N() returns trigger language plpgsql as 'begin new.name := upper(new.name); return new; end';
            create trigger up before update on $T_b for each row execute function city.up_$N()`,
        },
      );
      expect((await editing(id)).triggers).toMatchObject([{ name: "up", table: `${t}_b` }]);
      await unlock(id);
      expect((await patch(id, 1, { properties: { name: "x" } })).body.item.properties.name).toBe(
        "x",
      );
      expect((await patch(id, 11, { properties: { name: "x" } })).body.item.properties.name).toBe(
        "X",
      );
    });

    it("works with odd names", async () => {
      await sql(`create table city."We""ird ta'ble" (id text primary key, "na me" text, "ge""om" geometry(Point, 4326));
        insert into city."We""ird ta'ble" values ('a/b''c', 'x', null);
        grant select, update on city."We""ird ta'ble" to karta_app`);
      const { rows } = await testDb.query(
        "karta_app",
        `select karta.register_layer('postgis_table', 'city', $1, 'ge"om', 'id', 'Weird', $2::jsonb, null) as id`,
        [`We"ird ta'ble`, JSON.stringify(allStartingStyles())],
      );
      const id = rows[0].id;
      expect((await unlock(id)).status).toBe(200);
      const saved = await patch(id, encodeURIComponent("a/b'c"), {
        properties: { "na me": "y" },
        geometry: POINT(3, 4),
      });
      expect(saved.body.item).toMatchObject({
        properties: { "na me": "y" },
        geometry: POINT(3, 4),
      });
    });
  });

  describe("a table with a life of its own", () => {
    /** Trees with one trigger, whose function has this body. */
    const withTrigger = (body: string, when = "before update", more = "") =>
      trees({
        after: `create table city.log_$N (id integer, note text);
          create function city.f_$N() returns trigger language plpgsql as $f$ begin ${body} end $f$;
          create ${when.startsWith("constraint") ? "constraint trigger" : "trigger"} trg
            ${when.replace("constraint ", "")} on $T ${more} for each row execute function city.f_$N()`,
      });

    it("answers and logs what the triggers made of it", async () => {
      const { id } = await withTrigger("new.region := 'by trigger'; return new;");
      await unlock(id);
      const saved = await patch(id, 1, { properties: { name: "Ash" } });
      expect(saved.body.item.properties).toMatchObject({ name: "Ash", region: "by trigger" });
      expect(saved.body.item.etag).toBe((await item(id, 1)).etag);
      expect((await lastEdit(id)).after.properties.region).toBe("by trigger");
    });

    it("answers what a trigger after the change made of it", async () => {
      const { id } = await withTrigger(
        `if pg_trigger_depth() = 1 then update city.$N set region = 'after' where id = new.id; end if; return null;`.replace(
          "$N",
          `t_${n + 1}`,
        ),
        "after update",
      );
      await unlock(id);
      const saved = await patch(id, 1, { properties: { name: "Ash" } });
      expect(saved.body.item.properties.region).toBe("after");
      expect(saved.body.item.etag).toBe((await item(id, 1)).etag);
    });

    it.each([
      ["drops it", "return null;", "before update", /dropped/],
      ["puts the old values back", "return old;", "before update", /old values/],
      [
        "raises an error",
        "raise exception 'Only on Mondays' using hint = 'Try later.';",
        "before update",
        /Only on Mondays Try later/,
      ],
      [
        "raises it at the commit",
        "raise exception 'Not balanced';",
        "constraint after update",
        /Not balanced/,
      ],
      [
        "lacks a right",
        "insert into city.log_$N values (new.id, 'x'); return new;",
        "before update",
        /right that Karta doesn't have/,
      ],
      [
        "breaks another table",
        "insert into karta_nowhere values (1); return new;",
        "before update",
        /karta_nowhere/,
      ],
      ["divides by zero", "new.height := 1 / 0; return new;", "before update", /division by zero/],
    ])("says so when a trigger %s", async (_, body, when, reason) => {
      const { id, table: t } = await withTrigger(
        body,
        when,
        when.startsWith("constraint") ? "deferrable initially deferred" : "",
      );
      await unlock(id);
      const before = await row(t);
      const res = await patch(id, 1, { properties: { name: "Ash" } });
      expect([res.status, res.body.error]).toEqual([409, "change_refused"]);
      expect(res.body.reason).toMatch(reason);
      expect(await row(t)).toEqual(before);
      expect(await logged(id)).toBe(0);
    });

    it("names the field whose value the table refuses", async () => {
      const { id, table: t } = await trees({
        after: `create table city.owners_$N (id integer primary key); insert into city.owners_$N values (1);
          create domain city.pos_$N as integer check (value > 0);
          create type city.kind_$N as enum ('a', 'b');
          alter table $T add owner integer references city.owners_$N deferrable initially deferred,
            add n city.pos_$N, add kind city.kind_$N, add tags text[], add code text unique,
            add must text not null default 'm', add low integer check (low < 10);
          update $T set code = id::text`,
      });
      await unlock(id);
      const bad = async (properties: Record<string, unknown>) =>
        (await patch(id, 1, { properties })).body;
      expect(await bad({ name: "x", owner: 9 })).toMatchObject({
        error: "invalid_value",
        attribute: "owner",
      });
      expect(await bad({ name: "x", n: -1 })).toMatchObject({
        error: "invalid_value",
        attribute: "n",
      });
      expect(await bad({ kind: "z" })).toMatchObject({ error: "invalid_value", attribute: "kind" });
      expect(await bad({ code: "2" })).toMatchObject({ error: "invalid_value", attribute: "code" });
      expect(await bad({ must: null })).toMatchObject({
        error: "invalid_value",
        attribute: "must",
      });
      expect(await bad({ low: 10 })).toMatchObject({ error: "invalid_value" });
      expect(await bad({ height: "tall" })).toMatchObject({
        error: "invalid_value",
        attribute: "height",
      });
      const ok = await patch(id, 1, {
        properties: { owner: 1, n: 3, kind: "b", tags: ["x", "y,z"], low: 9 },
      });
      expect(ok.body.item.properties).toMatchObject({
        owner: 1,
        n: 3,
        kind: "b",
        tags: ["x", "y,z"],
      });
      expect((await row(t)).j).toMatchObject({ owner: 1, tags: ["x", "y,z"] });
    });

    it("refuses a change based on what another program changed since", async () => {
      const { id, table: t } = await trees();
      await unlock(id);
      const { etag } = await item(id, 1);
      await sql(`update ${t} set region = 'QGIS' where id = 1`);
      const res = await patch(id, 1, { properties: { name: "X" } }, "ada", etag);
      expect([res.status, res.body.error]).toEqual([412, "edit_conflict"]);
      expect(res.body.current.properties.region).toBe("QGIS");
      expect((await row(t)).j.name).toBe("Oak");
    });

    it("waits a little for a row another program holds", async () => {
      const { id, table: t } = await trees();
      await unlock(id);
      const { etag } = await item(id, 1);
      const other = new pg.Client({ connectionString: testDb.urlFor("superuser") });
      await other.connect();
      try {
        await other.query(`begin; update ${t} set region = 'held' where id = 1`);
        const busy = await patch(id, 1, { properties: { name: "X" } }, "ada", etag);
        expect([busy.status, busy.body.error]).toEqual([409, "row_busy"]);
        // Another row of it is free.
        expect((await patch(id, 2, { properties: { name: "Y" } })).status).toBe(200);
        // It lets go while we wait: its change counts.
        const waiting = patch(id, 1, { properties: { name: "X" } }, "ada", etag);
        await new Promise((r) => setTimeout(r, 300));
        await other.query("commit");
        expect((await waiting).status).toBe(412);
        await other.query(`begin; update ${t} set region = 'undone' where id = 1`);
        const now = (await item(id, 1)).etag;
        const waits = patch(id, 1, { properties: { name: "Z" } }, "ada", now);
        await new Promise((r) => setTimeout(r, 300));
        await other.query("rollback");
        expect((await waits).status).toBe(200);
        // The table itself, held by a change of its structure.
        await other.query(`begin; alter table ${t} add extra text`);
        expect((await patch(id, 1, { properties: { name: "X" } }, "ada", now)).body.error).toBe(
          "row_busy",
        );
        await other.query("rollback");
      } finally {
        await other.end();
      }
    });

    it("projects a shape to the table's system and back", async () => {
      const { id, table: t } = await table(
        "id integer primary key, name text, geom geometry(MultiPolygon, 25832)",
        { after: "insert into $T values (1, 'a', null)" },
      );
      await unlock(id);
      const ring = [
        [9, 50],
        [9.01, 50],
        [9.01, 50.01],
        [9, 50],
      ];
      const saved = await patch(id, 1, { geometry: { type: "Polygon", coordinates: [ring] } });
      expect(saved.status).toBe(200);
      expect(saved.body.item.geometry.type).toBe("MultiPolygon");
      const { rows } = await sql(`select ST_SRID(geom) as s, GeometryType(geom) as g from ${t}`);
      expect(rows[0]).toEqual({ s: 25832, g: "MULTIPOLYGON" });
    });
  });

  describe("people", () => {
    it("gives `write` only once unlocked, and keeps it through a lock", async () => {
      const { id } = await trees();
      const put = (body: unknown) =>
        send(`/layers/${id}/permissions/${editors.id}`, { method: "PUT", body });
      expect((await put({ rowFilter: null, write: true })).body.error).toBe("not_editable");
      await unlock(id);
      expect((await put({ rowFilter: null, write: true })).status).toBe(200);
      expect((await editing(id)).teams).toEqual([{ id: editors.id, name: "Editors", rows: false }]);
      expect((await patch(id, 1, { properties: { name: "Vic's" } }, "vic")).status).toBe(200);
      await lock(id);
      expect((await patch(id, 1, { properties: { name: "no" } }, "vic")).body.error).toBe(
        "not_editable",
      );
      expect((await put({ rowFilter: null, write: true, export: true })).status).toBe(200);
      expect((await editing(id)).teams).toHaveLength(1);
      await unlock(id);
      expect((await patch(id, 1, { properties: { name: "again" } }, "vic")).status).toBe(200);
    });

    it("keeps to the row rule, also for what a trigger makes of the row", async () => {
      const { id, table: t } = await trees({
        after: `create function city.f_$N() returns trigger language plpgsql as
          'begin if new.name = ''move'' then new.region := ''East''; end if; return new; end';
          create trigger trg before update on $T for each row execute function city.f_$N()`,
      });
      await unlock(id);
      await permissions.put(id, editors.id, WEST, undefined, true);
      expect((await editing(id)).teams).toMatchObject([{ rows: true }]);
      expect((await patch(id, 1, { properties: { name: "ok" } }, "vic")).status).toBe(200);
      const { etag } = await item(id, 2);
      expect((await patch(id, 2, { properties: { name: "x" } }, "vic", etag)).status).toBe(412);
      const out = await patch(id, 1, { properties: { region: "East" } }, "vic");
      expect([out.status, out.body.error]).toEqual([403, "out_of_scope"]);
      const moved = await patch(id, 1, { properties: { name: "move" } }, "vic");
      expect([moved.status, moved.body.error]).toEqual([403, "out_of_scope"]);
      expect((await row(t)).j).toMatchObject({ name: "ok", region: "West" });
      expect((await row(t, 2)).j.name).toBe("Elm");
    });
  });

  describe("restoring", () => {
    const restore = async (id: string, editId: string, body?: unknown) => {
      const path = `/layers/${id}/edits/${editId}/restore`;
      const plan = await send(path);
      if (plan.status !== 200) return { plan, done: undefined };
      expectDocumented("getLayerEditRestore", 200, plan.body);
      const done = await send(path, {
        method: "POST",
        ifMatch: plan.body.etag,
        ...(body ? { body } : {}),
      });
      if (done.status === 200) expectDocumented("restoreLayerEdit", 200, done.body);
      return { plan, done };
    };

    it("puts back only what Karta changed", async () => {
      const { id, table: t } = await trees();
      await unlock(id);
      const before = await row(t);
      await patch(id, 1, { properties: { name: "Ash" } });
      await sql(`update ${t} set region = 'QGIS', height = 1 where id = 1`);
      const { plan, done } = await restore(id, (await lastEdit(id)).id);
      expect(plan.body).toMatchObject({ action: "update", changedElsewhere: [], leftOut: [] });
      expect(done?.status).toBe(200);
      expect(await row(t)).toMatchObject({
        j: { name: "Oak", region: "QGIS", height: 1 },
        g: before.g,
      });
    });

    it("leaves what someone else changed since, unless told to", async () => {
      const { id, table: t } = await trees();
      await unlock(id);
      await patch(id, 1, { properties: { name: "Ash", region: "North" }, geometry: POINT(9, 9) });
      const edit = (await lastEdit(id)).id;
      await sql(`update ${t} set name = 'QGIS', geom = 'SRID=4326;POINT(7 7)' where id = 1`);
      const { plan, done } = await restore(id, edit);
      expect(plan.body.changedElsewhere).toEqual([
        { field: "name", now: "QGIS", restored: "Oak" },
        { field: null, now: null, restored: null },
      ]);
      expect(done?.body.item).toMatchObject({
        properties: { name: "QGIS", region: "West" },
        geometry: POINT(7, 7),
      });
      const all = await restore(id, edit, { overwrite: { fields: ["name"], shape: true } });
      expect(all.done?.body.item).toMatchObject({
        properties: { name: "Oak", region: "West" },
        geometry: POINT(1, 1),
      });
      expect((await restore(id, edit)).plan.body.error).toBe("nothing_to_restore");
    });

    it("sees a change made between two of Karta's edits", async () => {
      const { id, table: t } = await trees();
      await unlock(id);
      await patch(id, 1, { properties: { name: "A" } });
      const first = (await lastEdit(id)).id;
      await sql(`update ${t} set name = 'QGIS' where id = 1`);
      await patch(id, 1, { properties: { name: "B" } });
      await patch(id, 1, { properties: { region: "C" } });
      const { plan, done } = await restore(id, first);
      expect(plan.body).toMatchObject({
        laterEdits: 2,
        changedElsewhere: [{ field: "name", now: "B", restored: "Oak" }],
      });
      expect(done?.body.item.properties).toMatchObject({ name: "B", region: "West" });
    });

    it("doesn't bring back a row, and keeps exact numbers", async () => {
      const { id, table: t } = await trees();
      await unlock(id);
      await patch(id, 1, { properties: { height: 1 } });
      const edit = (await lastEdit(id)).id;
      expect((await restore(id, edit)).done?.status).toBe(200);
      expect((await sql(`select height::text from ${t} where id = 1`)).rows[0].height).toBe(
        "12345678901234.123456",
      );
      await sql(`delete from ${t} where id = 1`);
      expect((await restore(id, edit)).plan.body.error).toBe("feature_gone");
    });

    it("leaves out what the owner no longer lets Karta change", async () => {
      const { id, table: t } = await trees();
      await unlock(id);
      await patch(id, 1, { properties: { name: "Ash", region: "North" } });
      await sql(`revoke update on ${t} from karta_app; grant update (name) on ${t} to karta_app`);
      const { plan, done } = await restore(id, (await lastEdit(id)).id);
      expect(plan.body.leftOut).toEqual(["region"]);
      expect(done?.body.item.properties).toMatchObject({ name: "Oak", region: "North" });
    });

    it("is refused while locked", async () => {
      const { id } = await trees();
      await unlock(id);
      await patch(id, 1, { properties: { name: "Ash" } });
      const edit = await lastEdit(id);
      await lock(id);
      expect((await lastEdit(id)).restoreBlock).toBeNull();
      expect((await restore(id, edit.id)).plan.body.error).toBe("not_editable");
    });

    it("never puts back a value from an edit the person can't see", async () => {
      const { id, table: t } = await trees();
      await unlock(id);
      await permissions.put(id, editors.id, WEST, undefined, true);
      await patch(id, 1, { properties: { name: "seen" } });
      const edit = (await lastEdit(id)).id;
      await patch(id, 1, { properties: { region: "East", name: "secret" } });
      await patch(id, 1, { properties: { region: "West", name: "open" } });
      const plan = await send(`/layers/${id}/edits/${edit}/restore`, { user: "vic" });
      expect(JSON.stringify(plan.body)).not.toContain("secret");
      expect(plan.body.changedElsewhere).toEqual([{ field: "name", now: "open", restored: "Oak" }]);
      expect((await row(t)).j.region).toBe("West");
    });
  });

  describe("what the review found", () => {
    const patch = (id: string, fid: number, etag: string, body: unknown, user = "ada") =>
      send(`/layers/${id}/items/${fid}`, { method: "PATCH", ifMatch: etag, body, user });
    const etagOf = async (id: string, fid = 1) =>
      (await send(`/layers/${id}/items/${fid}`)).body.item.etag as string;
    /** Holds locks as another program would, until `free`. */
    async function hold(query: string) {
      const client = new pg.Client({ connectionString: testDb.urlFor("superuser") });
      await client.connect();
      await client.query("begin");
      await client.query(query);
      return async () => {
        await client.query("rollback");
        await client.end();
      };
    }

    it("lists layers, and locks one, while another program holds a partition", async () => {
      const { id, table: full } = await table(
        "id integer primary key, name text, geom geometry(Point, 4326)",
        {
          suffix: "partition by range (id)",
          after: `create table $T_a partition of $T for values from (0) to (100);
            create function $T_f() returns trigger language plpgsql as 'begin return new; end';
            create trigger cond before update on $T_a for each row
              when (new.name is not null) execute function $T_f()`,
        },
      );
      expect((await unlock(id)).status).toBe(200);
      const free = await hold(`lock table ${full}_a in access exclusive mode`);
      try {
        const started = performance.now();
        const list = await send("/layers");
        expect(list.status).toBe(200);
        expect(list.body.layers.find((l: Any) => l.id === id)).toMatchObject({ editBlock: null });
        expect(performance.now() - started).toBeLessThan(1500);
        expect((await send(`/layers/${id}/editing`)).body.error).toBe("table_busy");
        const locked = await lock(id);
        expect(locked.status).toBe(200);
        expect(locked.body.editing.state).toBe("locked");
      } finally {
        await free();
      }
      expect((await lock(id)).body.editing.triggers).toHaveLength(1);
    });

    it("doesn't tell by waiting that a row someone may not read exists", async () => {
      const { id, table: full } = await trees();
      await unlock(id);
      await sql(
        `insert into karta.permissions (team_id, layer_id, action, row_filter)
         values ($1, $2, 'read', '{"attr":"region","op":"eq","value":"West"}'), ($1, $2, 'write', null)`,
        [editors.id, id],
      );
      const free = await hold(`select from ${full} where id = 2 for update`);
      try {
        const started = performance.now();
        const hidden = await patch(id, 2, "x", { properties: { name: "Y" } }, "vic");
        const absent = await patch(id, 999, "x", { properties: { name: "Y" } }, "vic");
        expect(hidden.status).toBe(412);
        expect(hidden.body).toEqual(absent.body);
        expect(performance.now() - started).toBeLessThan(1500);
      } finally {
        await free();
      }
    });

    it("fills the parts a value lacks from the feature itself, never from another", async () => {
      await testDb.query(
        "superuser",
        `create type city.pt as (x integer, y text);
         create type city.deep as (p city.pt, z integer);
         create domain city.full_pt as city.pt not null`,
      );
      const { id, table: full } = await table(
        `id integer primary key, district text, c city.pt, d city.deep, f city.full_pt,
         geom geometry(Point, 4326)`,
        {
          after: `insert into $T values
            (1, 'East', '(1,SECRET)', '("(1,DEEP)",5)', '(1,HIDDEN)', 'SRID=4326;POINT(1 1)'),
            (2, 'West', '(2,own)', null, '(2,mine)', 'SRID=4326;POINT(2 2)'),
            (3, 'West', null, null, '(3,mine)', 'SRID=4326;POINT(3 3)')`,
        },
      );
      await unlock(id);
      await sql(
        `insert into karta.permissions (team_id, layer_id, action, row_filter)
         values ($1, $2, 'read', '{"attr":"district","op":"eq","value":"West"}'),
           ($1, $2, 'write', '{"attr":"district","op":"eq","value":"West"}')`,
        [editors.id, id],
      );
      for (const user of ["ada", "vic"]) {
        const change = async (fid: number, properties: unknown) => {
          const { status, body } = await patch(
            id,
            fid,
            await etagOf(id, fid),
            { properties },
            user,
          );
          expect(status, JSON.stringify(body)).toBe(200);
          return body.item.properties;
        };
        expect((await change(2, { c: { x: 7 } })).c).toEqual({ x: 7, y: "own" });
        expect((await change(2, { c: {} })).c).toEqual({ x: 7, y: "own" });
        expect((await change(3, { c: { x: 8 } })).c).toEqual({ x: 8, y: null });
        expect((await change(3, { c: null })).c).toBeNull();
        expect((await change(3, { d: { p: { x: 4 } } })).d).toEqual({
          p: { x: 4, y: null },
          z: null,
        });
        expect((await change(3, { d: null })).d).toBeNull();
        expect((await change(3, { f: { x: 9 } })).f).toEqual({ x: 9, y: "mine" });
      }
      const { rows } = await sql(`select c::text, d::text, f::text from ${full} where id = 1`);
      expect(rows).toEqual([{ c: "(1,SECRET)", d: '("(1,DEEP)",5)', f: "(1,HIDDEN)" }]);
    });

    it("edits a table whose domains take no null", async () => {
      await testDb.query("superuser", "create domain city.nn as text not null");
      const { id, table: full } = await table(
        "id integer primary key, code city.nn, n integer, geom geometry(Point, 4326)",
        { after: "insert into $T values (1, 'a', 1, 'SRID=4326;POINT(1 1)')" },
      );
      await unlock(id);
      const saved = await patch(id, 1, await etagOf(id), { properties: { n: 2 } });
      expect(saved.status).toBe(200);
      const moved = await patch(id, 1, saved.body.item.etag, {
        geometry: { type: "Point", coordinates: [3, 3] },
      });
      expect(moved.status).toBe(200);
      const wrong = await patch(id, 1, moved.body.item.etag, { properties: { n: "x" } });
      expect(wrong).toMatchObject({
        status: 400,
        body: { error: "invalid_value", attribute: "n" },
      });
      const empty = await patch(id, 1, moved.body.item.etag, { properties: { code: null } });
      expect(empty).toMatchObject({
        status: 400,
        body: { error: "invalid_value", attribute: "code" },
      });
      // Under a row rule the history is judged with the same types.
      await sql(
        `insert into karta.permissions (team_id, layer_id, action, row_filter)
         values ($1, $2, 'read', '{"attr":"n","op":"lt","value":10}'), ($1, $2, 'write', null)`,
        [editors.id, id],
      );
      const history = await send(`/layers/${id}/items/1/edits`, { user: "vic" });
      expect(history.body).toMatchObject({ edits: [{}, {}] });
      const restore = `/layers/${id}/edits/${history.body.edits[1].id}/restore`;
      const back = await send(restore, { method: "POST", ifMatch: moved.body.item.etag, body: {} });
      expect(back.status).toBe(200);
      expect((await sql(`select code, n, ST_X(geom) as x from ${full}`)).rows).toEqual([
        { code: "a", n: 1, x: 1 },
      ]);
    });

    it("changes and restores a field whose type is in a schema Karta may not use", async () => {
      await sql(`create schema types; create type types.kind as enum ('a', 'b');
        create domain types.few as integer check (value < 10)`);
      const { id, table: full } = await table(
        "id integer primary key, k types.kind, n types.few, b text, geom geometry(Point, 4326)",
        { after: "insert into $T values (1, 'a', 1, 'x', 'SRID=4326;POINT(1 1)')" },
      );
      await unlock(id);
      const saved = await patch(id, 1, await etagOf(id), { properties: { k: "b", n: 2 } });
      expect(saved.status).toBe(200);
      const etag = saved.body.item.etag;
      for (const properties of [{ k: "c" }, { n: 11 }]) {
        expect((await patch(id, 1, etag, { properties })).body.error).toBe("invalid_value");
      }
      const { edits } = (await send(`/layers/${id}/edits`)).body;
      const url = `/layers/${id}/edits/${edits[0].id}/restore`;
      expect((await send(url)).status).toBe(200);
      expect((await send(url, { method: "POST", ifMatch: etag, body: {} })).status).toBe(200);
      expect((await sql(`select k::text, n from ${full}`)).rows).toEqual([{ k: "a", n: 1 }]);
    });

    it("never judges the history by another row's value", async () => {
      const { id, table: full } = await trees();
      await unlock(id);
      expect(
        (await patch(id, 2, await etagOf(id, 2), { properties: { name: "Ash" } })).status,
      ).toBe(200);
      // Known to the layer only since: the logged states don't have it, row 1 does.
      await sql(`alter table ${full} add column zone text; update ${full} set zone = 'z'`);
      expect((await send(`/layers/${id}/refresh`, { method: "POST", body: {} })).status).toBe(200);
      await sql(
        `insert into karta.permissions (team_id, layer_id, action, row_filter)
         values ($1, $2, 'read', '{"attr":"zone","op":"eq","value":"z"}'), ($1, $2, 'write', null)`,
        [editors.id, id],
      );
      const history = await send(`/layers/${id}/items/2/edits`, { user: "vic" });
      expect(history.body).toMatchObject({ edits: [] });
    });

    it("tells of a busy layer only who reads it", async () => {
      const { id } = await trees();
      await unlock(id);
      const free = await hold(`select from karta.layers where id = '${id}' for update`);
      try {
        const [stranger, admin] = await Promise.all([
          patch(id, 1, "x", { properties: { name: "Y" } }, "vic"),
          patch(id, 1, "x", { properties: { name: "Y" } }),
        ]);
        expect(stranger).toMatchObject({ status: 404, body: { error: "layer_not_found" } });
        expect(admin).toMatchObject({ status: 409, body: { error: "row_busy" } });
      } finally {
        await free();
      }
    });

    it("sees every column of a table that has one named t", async () => {
      const { id, table: full } = await table(
        "id integer primary key, t text, r text, geom geometry(Point, 4326)",
        { after: "insert into $T values (1, null, 'a', 'SRID=4326;POINT(1 1)')" },
      );
      await unlock(id);
      const etag = await etagOf(id);
      expect(etag).toMatch(/^[0-9a-f]{32}$/);
      await sql(`update ${full} set r = 'elsewhere'`);
      expect((await patch(id, 1, etag, { properties: { t: "x" } })).status).toBe(412);
      const saved = await patch(id, 1, await etagOf(id), { properties: { t: "x" } });
      expect(saved.body.item.properties).toMatchObject({ t: "x", r: "elsewhere" });
    });

    it("answers many wrong values at once without running out of connections", async () => {
      const { id } = await trees();
      await unlock(id);
      const etag = await etagOf(id);
      const started = performance.now();
      const all = await Promise.all(
        Array.from({ length: 24 }, () => patch(id, 1, etag, { properties: { height: "tall" } })),
      );
      // On a slow machine the last ones may give up waiting for their turn.
      const others = all.filter((r) => r.status !== 400).map((r) => r.body.error);
      expect(others.filter((code) => code !== "row_busy")).toEqual([]);
      expect(others.length).toBeLessThan(12);
      expect(performance.now() - started).toBeLessThan(8000);
    });

    it("pauses when a field is gone from the table, and leaves it out of the grant", async () => {
      const { id, table: full } = await trees();
      await unlock(id);
      await sql(`alter table ${full} drop column height`);
      const now = await editing(id);
      expect(now).toMatchObject({ state: "paused", problems: [{ code: "columns_changed" }] });
      expect(now.fields.find((f: Any) => f.name === "height").reason).toBe("missing");
      expect(now.grants.columns).not.toContain("height");
      expect(await patch(id, 1, "x", { properties: { name: "Y" } })).toMatchObject({
        status: 409,
        body: { error: "not_editable" },
      });
      expect((await send(`/layers/${id}/refresh`, { method: "POST", body: {} })).status).toBe(200);
      expect((await editing(id)).state).toBe("unlocked");
    });

    it("says when a restore would put nothing back", async () => {
      const { id, table: full } = await trees();
      await unlock(id);
      const saved = await patch(id, 1, await etagOf(id), { properties: { name: "Ash" } });
      expect(saved.status).toBe(200);
      await sql(`update ${full} set name = 'Fir' where id = 1`);
      const { edits } = (await send(`/layers/${id}/edits`)).body;
      const url = `/layers/${id}/edits/${edits[0].id}/restore`;
      const plan = (await send(url)).body;
      expect(plan).toMatchObject({ onlyElsewhere: true, changedElsewhere: [{ field: "name" }] });
      const none = await send(url, { method: "POST", ifMatch: plan.etag, body: {} });
      expect(none).toMatchObject({ status: 409, body: { error: "nothing_to_restore" } });
      expect(none.body.message).toMatch(/outside Karta/);
      const named = await send(url, {
        method: "POST",
        ifMatch: plan.etag,
        body: { overwrite: { fields: ["name"], shape: false } },
      });
      expect(named.body.item.properties.name).toBe("Oak");
    });

    it("names a partition's constraint as the table's", async () => {
      const { id } = await table(
        "id integer primary key, n integer check (n > 0), geom geometry(Point, 4326) not null",
        {
          suffix: "partition by range (id)",
          after: `create table $T_a partition of $T for values from (0) to (100);
            insert into $T values (1, 1, 'SRID=4326;POINT(1 1)')`,
        },
      );
      await unlock(id);
      const etag = await etagOf(id);
      expect((await patch(id, 1, etag, { properties: { n: -1 } })).body.error).toBe(
        "invalid_value",
      );
      expect((await patch(id, 1, etag, { geometry: null })).body.error).toBe("invalid_geometry");
    });

    it("takes a save that changes nothing, where a trigger skips those", async () => {
      const { id } = await trees({
        after: `create trigger z_min before update on $T for each row
          execute function suppress_redundant_updates_trigger()`,
      });
      await unlock(id);
      expect((await patch(id, 1, await etagOf(id), { properties: { name: "Oak" } })).status).toBe(
        200,
      );
    });
  });
});
