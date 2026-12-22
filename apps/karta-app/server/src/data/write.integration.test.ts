/**
 * Feature editing through /api (D-125 to D-128): who may write, the row rule
 * on the old and the new row, etags and conflicts, values and geometries
 * checked by PostgreSQL and PostGIS, the revision bump with its NOTIFY, the
 * edit log, and what keeps cached and published tiles fresh. Upload tables
 * are made as the worker makes them; the app connects as karta_app.
 */
import { randomUUID } from "node:crypto";
import type { RowRule } from "@karta/job-types/row-rule";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CurrentUser } from "../auth/guard.js";
import { loadCatalog } from "../catalog/cache.js";
import { CATALOG_CHANNEL } from "../catalog/notify.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { createJobService } from "../jobs/service.js";
import { createPermissionService, type PermissionService } from "../permissions/service.js";
import { createLayerRegistry } from "../registry/layers.js";
import { allStartingStyles } from "../registry/starting-styles.js";
import { apiRoutes } from "../routes/api.js";
import { unusedService } from "../testing/catalog.js";
import { type FakeQueue, fakeQueue } from "../testing/fakes.js";
import { expectDocumented } from "../testing/openapi.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createTileTokenService } from "../tiles/token.js";
import { createDataService } from "./service.js";
import { createFeatureEditService } from "./write.js";

const APP = "http://localhost:5173";
const WEST: RowRule = { attr: "region", op: "eq", value: "West" };

// biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
const json = async (res: Response): Promise<any> => res.json();

describe.skipIf(!adminUrl)("feature editing (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let app: Hono;
  let queue: FakeQueue;
  let permissions: PermissionService;
  const users: Record<string, CurrentUser> = {};
  let viewerRole: string;
  let n = 0;

  const sql = (text: string, params?: unknown[]) => testDb.query("superuser", text, params);

  /** An upload table and its layer, as vector_ingest makes them (D-049, D-127). */
  async function uploadLayer(columns: string, rows = ""): Promise<{ id: string; table: string }> {
    const table = `t_${++n}_${randomUUID().slice(0, 4)}`;
    await testDb.query(
      "karta_worker",
      `create table karta_data.${table} (karta_fid bigserial primary key, ${columns});
       ${rows.replaceAll("$T", `karta_data.${table}`)}
       grant select, insert, update, delete on karta_data.${table} to karta_app;
       grant usage on sequence karta_data.${table}_karta_fid_seq to karta_app;`,
    );
    const { rows: out } = await testDb.query(
      "karta_worker",
      `select karta.register_layer('upload', 'karta_data', $1, 'geom', null, $2, $3::jsonb, null) as id`,
      [table, table, JSON.stringify(allStartingStyles())],
    );
    return { id: out[0].id, table };
  }

  /** A points layer with four schools: two West, one East, one without a region. */
  const schools = () =>
    uploadLayer(
      `name text, capacity integer, region text, code varchar(5), opened date,
       geom geometry(Point, 4326)`,
      `insert into $T (name, capacity, region, code, opened, geom) values
         ('A', 100, 'West', 'a', '2020-01-01', ST_SetSRID(ST_MakePoint(13.40, 52.50), 4326)),
         ('B', 200, 'West', 'b', null, ST_SetSRID(ST_MakePoint(13.41, 52.51), 4326)),
         ('C', 300, 'East', 'c', null, ST_SetSRID(ST_MakePoint(13.42, 52.52), 4326)),
         ('D', 400, null, 'd', null, ST_SetSRID(ST_MakePoint(13.43, 52.53), 4326));`,
    );

  async function send(
    path: string,
    init: { method?: string; user?: string; body?: unknown; ifMatch?: string } = {},
  ): Promise<Response> {
    const headers = new Headers({ "x-test-user": init.user ?? "ada" });
    if (init.body !== undefined) headers.set("content-type", "application/json");
    if (init.ifMatch !== undefined) headers.set("if-match", init.ifMatch);
    return app.request(`/api${path}`, {
      method: init.method ?? "GET",
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
  }

  async function itemOf(layerId: string, fid: string | number, user = "ada") {
    const res = await send(`/layers/${layerId}/items/${fid}`, { user });
    return { status: res.status, body: await json(res) };
  }

  const revisionOf = async (id: string): Promise<number> =>
    Number((await sql("select revision from karta.layers where id = $1", [id])).rows[0].revision);

  async function grant(layerId: string, rowFilter: RowRule | null, write = true) {
    await permissions.put(layerId, viewerRole, rowFilter, undefined, write);
  }

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    await sql(`
      create schema city;
      create table city.places (id integer primary key, region text, geom geometry(Point, 4326));
      insert into city.places values (1, 'West', ST_SetSRID(ST_MakePoint(1, 1), 4326));
      grant usage on schema city to karta_app;
      grant select on all tables in schema city to karta_app;
    `);
    const roles = await sql(
      `select (select id from karta.roles where is_admin order by created_at limit 1) as admin,
         (select id from karta.roles where name = 'Viewer') as viewer`,
    );
    const adminRole: string = roles.rows[0].admin;
    viewerRole = roles.rows[0].viewer;
    const inserted = await sql(
      `insert into karta.users (name, email, role_id) values
         ('Ada', 'ada@example.test', $1), ('Vic', 'vic@example.test', $2)
       returning id, name, email`,
      [adminRole, viewerRole],
    );
    for (const row of inserted.rows) {
      const isAdmin = row.name === "Ada";
      users[String(row.name).toLowerCase()] = {
        id: row.id,
        email: row.email,
        name: row.name,
        roleId: isAdmin ? adminRole : viewerRole,
        roleName: isAdmin ? "Admin" : "Viewer",
        isAdmin,
      };
    }

    db = createDb(testDb.urlFor("karta_app"), "5s");
    queue = fakeQueue();
    const jobs = createJobService(db, queue);
    const registry = createLayerRegistry(db, { dataSchema: "karta_data", jobs });
    permissions = createPermissionService(db, { dataSchema: "karta_data" });
    app = new Hono();
    app.route(
      "/api",
      apiRoutes({
        authHandler: async () => new Response(null),
        resolveUser: async (h) => users[h.get("x-test-user") ?? "ada"] ?? null,
        publicAppUrl: APP,
        registry,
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
        roles: unusedService(),
        permissions,
        catalog: { current: () => loadCatalog(db) },
        data: createDataService(db),
        edits: createFeatureEditService(db, {
          dataSchema: "karta_data",
          jobs,
          log: () => {},
        }),
      }),
    );
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  describe("as an admin", () => {
    it("adds, changes and deletes a feature, with etags, revisions and the log", async () => {
      const { id } = await schools();
      const before = await revisionOf(id);

      const list = await json(await send(`/layers/${id}/items`));
      expect(list.rows[0].etag).toMatch(/^[0-9a-f]{32}$/);
      expectDocumented("listLayerItems", 200, list);

      const created = await send(`/layers/${id}/items`, {
        method: "POST",
        body: {
          properties: { name: "E", capacity: "250", region: "West" },
          geometry: { type: "Point", coordinates: [13.44, 52.54] },
        },
      });
      expect(created.status).toBe(201);
      const createdBody = await json(created);
      expectDocumented("createLayerItem", 201, createdBody);
      const { item, revision } = createdBody;
      expect(item).toMatchObject({
        id: 5,
        properties: { name: "E", capacity: 250, region: "West", karta_fid: 5 },
        geometry: { type: "Point", coordinates: [13.44, 52.54] },
      });
      expect(revision).toBe(before + 1);

      const got = await itemOf(id, 5);
      expect(got.status).toBe(200);
      expect(got.body.item).toEqual(item);
      expectDocumented("getLayerItem", 200, got.body);

      // Partial: only capacity changes.
      const patched = await send(`/layers/${id}/items/5`, {
        method: "PATCH",
        ifMatch: `"${item.etag}"`,
        body: { properties: { capacity: 260 } },
      });
      expect(patched.status).toBe(200);
      const after = await json(patched);
      expectDocumented("updateLayerItem", 200, after);
      expect(after.item.properties).toMatchObject({ name: "E", capacity: 260 });
      expect(after.item.etag).not.toBe(item.etag);
      expect(after.revision).toBe(before + 2);

      // The old etag no longer matches: 412 with the row as it is now.
      const stale = await send(`/layers/${id}/items/5`, {
        method: "PATCH",
        ifMatch: item.etag,
        body: { properties: { capacity: 1 } },
      });
      expect(stale.status).toBe(412);
      const conflict = await json(stale);
      expect(conflict.error).toBe("edit_conflict");
      expect(conflict.message).toBe("Someone changed this feature since you opened it.");
      expect(conflict.current).toEqual(after.item);

      // Geometry only, and none.
      const moved = await send(`/layers/${id}/items/5`, {
        method: "PATCH",
        ifMatch: after.item.etag,
        body: { geometry: null },
      });
      expect(moved.status).toBe(200);
      const nulled = await json(moved);
      expect(nulled.item.geometry).toBeNull();

      const noEtag = await send(`/layers/${id}/items/5`, { method: "DELETE" });
      expect(noEtag.status).toBe(428);
      expect((await json(noEtag)).message).toBe("Send the feature's etag in If-Match.");

      const deleted = await send(`/layers/${id}/items/5`, {
        method: "DELETE",
        ifMatch: nulled.item.etag,
      });
      expect(deleted.status).toBe(200);
      const deletedBody = await json(deleted);
      expect(deletedBody).toEqual({ revision: before + 4 });
      expectDocumented("deleteLayerItem", 200, deletedBody);
      expect((await itemOf(id, 5)).body.error).toBe("item_not_found");

      // Gone: 412 with current null.
      const gone = await send(`/layers/${id}/items/5`, {
        method: "DELETE",
        ifMatch: nulled.item.etag,
      });
      expect(gone.status).toBe(412);
      expect((await json(gone)).current).toBeNull();

      const log = await json(await send(`/layers/${id}/edits`));
      expectDocumented("listLayerEdits", 200, log);
      expect(log.edits.map((e: { action: string }) => e.action)).toEqual([
        "delete",
        "update",
        "update",
        "insert",
      ]);
      const [del, , upd, ins] = log.edits;
      expect(ins).toMatchObject({
        featureId: "5",
        user: { id: users.ada?.id, name: "Ada", email: "ada@example.test" },
        before: null,
        after: {
          type: "Feature",
          id: 5,
          properties: { capacity: 250 },
          geometry: { type: "Point" },
        },
      });
      expect(ins.after.properties.etag).toBeUndefined();
      expect(upd.before.properties.capacity).toBe(250);
      expect(upd.after.properties.capacity).toBe(260);
      expect(del.after).toBeNull();
      expect(del.before.id).toBe(5);
      expect(log.next).toBeNull();
    });

    it("pages the edit log by cursor and checks its query", async () => {
      const { id } = await schools();
      for (const name of ["x", "y", "z"]) {
        const res = await send(`/layers/${id}/items`, {
          method: "POST",
          body: { properties: { name }, geometry: null },
        });
        expect(res.status).toBe(201);
      }
      const first = await json(await send(`/layers/${id}/edits?limit=2`));
      expect(
        first.edits.map(
          (e: { after: { properties: { name: string } } }) => e.after.properties.name,
        ),
      ).toEqual(["z", "y"]);
      expect(first.next).toEqual(expect.any(String));
      const second = await json(await send(`/layers/${id}/edits?limit=2&cursor=${first.next}`));
      expect(second.edits).toHaveLength(1);
      expect(second.edits[0].after.properties.name).toBe("x");
      expect(second.next).toBeNull();

      expect((await send(`/layers/${id}/edits?limit=101`)).status).toBe(400);
      expect((await json(await send(`/layers/${id}/edits?sort=asc`))).error).toBe("invalid_query");
      expect((await json(await send(`/layers/${id}/edits?cursor=nope`))).error).toBe(
        "invalid_cursor",
      );
      const viewer = await send(`/layers/${id}/edits`, { user: "vic" });
      expect(viewer.status).toBe(403);
      expect((await json(viewer)).error).toBe("admin_required");
    });

    it("bumps the revision and notifies the catalog in the same transaction", async () => {
      const { id } = await schools();
      const listener = new pg.Client({ connectionString: testDb.urlFor("superuser") });
      await listener.connect();
      const heard: string[] = [];
      listener.on("notification", (m) => heard.push(m.payload ?? ""));
      await listener.query(`listen ${CATALOG_CHANNEL}`);
      try {
        const res = await send(`/layers/${id}/items`, {
          method: "POST",
          body: { properties: { name: "N" }, geometry: null },
        });
        expect(res.status).toBe(201);
        await new Promise((r) => setTimeout(r, 100));
        expect(heard.map((p) => JSON.parse(p))).toContainEqual({
          entity: "layer",
          id,
          action: "update",
        });
      } finally {
        await listener.end();
      }
    });

    it("refuses values PostgreSQL refuses, naming the attribute", async () => {
      const { id } = await schools();
      const post = (properties: Record<string, unknown>) =>
        send(`/layers/${id}/items`, { method: "POST", body: { properties, geometry: null } });

      const wrongType = await post({ name: "Q", capacity: "many" });
      expect(wrongType.status).toBe(400);
      expect(await json(wrongType)).toMatchObject({
        error: "invalid_value",
        attribute: "capacity",
        message: "capacity must be an integer.",
      });
      const fraction = await json(await post({ capacity: 2.5 }));
      expect(fraction.attribute).toBe("capacity");
      const tooLong = await json(await post({ code: "abcdefgh" }));
      expect(tooLong).toMatchObject({
        error: "invalid_value",
        attribute: "code",
        message: "code must be at most 5 characters.",
      });
      const date = await json(await post({ opened: "the first of May" }));
      expect(date).toMatchObject({ attribute: "opened", error: "invalid_value" });
      expect(date.message).toMatch(/^opened must be a date/);

      const unknown = await json(await post({ colour: "red" }));
      expect(unknown).toMatchObject({
        error: "invalid_body",
        message: "Unknown attribute colour.",
      });
      const fid = await json(await post({ karta_fid: 99 }));
      expect(fid).toMatchObject({ error: "invalid_body", message: "karta_fid cannot be changed." });
      const geom = await json(await post({ geom: null }));
      expect(geom.message).toBe("geom cannot be changed.");
      // Nothing was written.
      expect(
        (await sql(`select count(*)::int as n from karta.feature_edits where layer_id = $1`, [id]))
          .rows[0].n,
      ).toBe(0);
    });

    it("checks geometries: family, range, Multi columns, transform and validity", async () => {
      const points = await schools();
      const post = (layer: string, geometry: unknown) =>
        send(`/layers/${layer}/items`, { method: "POST", body: { properties: {}, geometry } });

      const line = await json(
        await post(points.id, {
          type: "LineString",
          coordinates: [
            [0, 0],
            [1, 1],
          ],
        }),
      );
      expect(line).toMatchObject({
        error: "invalid_geometry",
        reason: "This layer holds points; the geometry is a LineString.",
      });
      const outside = await json(await post(points.id, { type: "Point", coordinates: [200, 10] }));
      expect(outside.error).toBe("invalid_geometry");
      expect(outside.reason).toMatch(/outside longitude ±180/);
      const notGeoJson = await json(await post(points.id, { type: "Blob", coordinates: [] }));
      expect(notGeoJson.error).toBe("invalid_geometry");
      // A 3D point into a 2D column is made 2D.
      const z = await post(points.id, { type: "Point", coordinates: [13, 52, 30] });
      expect(z.status).toBe(201);
      expect((await json(z)).item.geometry.coordinates).toEqual([13, 52]);

      // MultiLineString in Web Mercator: a LineString is made Multi and transformed.
      const roads = await uploadLayer("name text, geom geometry(MultiLineString, 3857)");
      const road = await post(roads.id, {
        type: "LineString",
        coordinates: [
          [13.4, 52.5],
          [13.5, 52.6],
        ],
      });
      expect(road.status).toBe(201);
      const saved = (await json(road)).item;
      expect(saved.geometry.type).toBe("MultiLineString");
      expect(saved.geometry.coordinates[0][0][0]).toBeCloseTo(13.4, 6);
      const stored = await sql(
        `select ST_GeometryType(geom) as t, ST_SRID(geom) as srid from karta_data.${roads.table}`,
      );
      expect(stored.rows[0]).toEqual({ t: "ST_MultiLineString", srid: 3857 });

      // A NOT NULL polygon column: null is refused, and so is a bow tie.
      const parcels = await uploadLayer("name text, geom geometry(MultiPolygon, 4326) not null");
      const empty = await json(await post(parcels.id, null));
      expect(empty).toMatchObject({ error: "invalid_geometry" });
      expect(empty.reason).toMatch(/needs a geometry/);
      const bowTie = await json(
        await post(parcels.id, {
          type: "Polygon",
          coordinates: [
            [
              [0, 0],
              [1, 1],
              [1, 0],
              [0, 1],
              [0, 0],
            ],
          ],
        }),
      );
      expect(bowTie.error).toBe("invalid_geometry");
      expect(bowTie.reason).toMatch(/Self-intersection/i);
    });
  });

  describe("as a role with write", () => {
    it("needs write, and edits only within its row rule", async () => {
      const { id } = await schools();
      // Read without write.
      await permissions.put(id, viewerRole, WEST);
      const denied = await send(`/layers/${id}/items`, {
        method: "POST",
        user: "vic",
        body: { properties: { region: "West" }, geometry: null },
      });
      expect(denied.status).toBe(403);
      expect(await json(denied)).toMatchObject({
        error: "write_required",
        message: "You do not have permission to edit this layer.",
      });
      const layers = await json(await send(`/layers/${id}`, { user: "vic" }));
      expect(layers.layer).toMatchObject({ canEdit: false, editBlock: null });
      expectDocumented("getLayer", 200, layers);

      await grant(id, WEST);
      expect((await json(await send(`/layers/${id}`, { user: "vic" }))).layer.canEdit).toBe(true);
      const perms = await json(await send(`/layers/${id}/permissions`));
      expect(perms.permissions[0]).toMatchObject({ action: "read", write: true, export: false });
      expectDocumented("listLayerPermissions", 200, perms);

      // Inside the rule: fine.
      const a = await itemOf(id, 1, "vic");
      expect(a.status).toBe(200);
      const ok = await send(`/layers/${id}/items/1`, {
        method: "PATCH",
        user: "vic",
        ifMatch: a.body.item.etag,
        body: { properties: { capacity: 101 } },
      });
      expect(ok.status).toBe(200);
      const fresh = (await json(ok)).item;

      // Moving it out of the rule: refused, nothing changes.
      const out = await send(`/layers/${id}/items/1`, {
        method: "PATCH",
        user: "vic",
        ifMatch: fresh.etag,
        body: { properties: { region: "East" } },
      });
      expect(out.status).toBe(403);
      expect(await json(out)).toMatchObject({
        error: "out_of_scope",
        message: "The new values are outside the rows your role may edit.",
      });
      expect((await itemOf(id, 1)).body.item.properties.region).toBe("West");

      // An insert outside the rule: refused.
      const insertOut = await send(`/layers/${id}/items`, {
        method: "POST",
        user: "vic",
        body: { properties: { region: "East" }, geometry: null },
      });
      expect(insertOut.status).toBe(403);
      expect((await json(insertOut)).error).toBe("out_of_scope");
      const insertIn = await send(`/layers/${id}/items`, {
        method: "POST",
        user: "vic",
        body: { properties: { region: "West", name: "V" }, geometry: null },
      });
      expect(insertIn.status).toBe(201);

      // A row outside the rule is invisible: 404 to read, 412 with null to change.
      const east = await sql(
        `select md5(t::text) as etag from karta_data.${(await sql("select source_table from karta.layers where id = $1", [id])).rows[0].source_table} t where karta_fid = 3`,
      );
      expect((await itemOf(id, 3, "vic")).body.error).toBe("item_not_found");
      const hidden = await send(`/layers/${id}/items/3`, {
        method: "DELETE",
        user: "vic",
        ifMatch: east.rows[0].etag,
      });
      expect(hidden.status).toBe(412);
      expect((await json(hidden)).current).toBeNull();
      expect((await itemOf(id, 3)).status).toBe(200);

      // Removing read removes write.
      await permissions.remove(id, viewerRole);
      const gone = await send(`/layers/${id}/items`, {
        method: "POST",
        user: "vic",
        body: { properties: { region: "West" }, geometry: null },
      });
      expect(gone.status).toBe(404);
      expect(
        (await sql("select count(*)::int as n from karta.permissions where layer_id = $1", [id]))
          .rows[0].n,
      ).toBe(0);
    });

    it("edits the whole layer without a rule", async () => {
      const { id } = await schools();
      await grant(id, null);
      const c = await itemOf(id, 3, "vic");
      const res = await send(`/layers/${id}/items/3`, {
        method: "PATCH",
        user: "vic",
        ifMatch: c.body.item.etag,
        body: { properties: { region: "West" } },
      });
      expect(res.status).toBe(200);
      const log = await json(await send(`/layers/${id}/edits`));
      expect(log.edits[0].user.name).toBe("Vic");
    });
  });

  describe("which layers", () => {
    it("refuses a registered table, and never writes to it", async () => {
      const registry = createLayerRegistry(db, {
        dataSchema: "karta_data",
        jobs: createJobService(db, fakeQueue()),
      });
      const layer = await registry.registerTable({ schema: "city", table: "places" });
      const view = await json(await send(`/layers/${layer.id}`));
      expect(view.layer).toMatchObject({ canEdit: false, editBlock: "not_upload" });

      const res = await send(`/layers/${layer.id}/items`, {
        method: "POST",
        body: { properties: { region: "East" }, geometry: null },
      });
      expect(res.status).toBe(409);
      expect(await json(res)).toMatchObject({
        error: "not_editable",
        message: "Only layers loaded from an upload can be edited.",
      });
      const patch = await send(`/layers/${layer.id}/items/1`, {
        method: "PATCH",
        ifMatch: "x",
        body: { properties: { region: "East" } },
      });
      expect(patch.status).toBe(409);
      expect((await sql("select region from city.places")).rows).toEqual([{ region: "West" }]);

      const granted = await send(`/layers/${layer.id}/permissions/${viewerRole}`, {
        method: "PUT",
        body: { rowFilter: null, write: true },
      });
      expect(granted.status).toBe(400);
      expect(await json(granted)).toMatchObject({
        error: "not_editable",
        message: "Only layers loaded from an upload can be edited.",
      });
    });

    it("refuses a layer without a feature id", async () => {
      const { id } = await schools();
      await sql(
        "update karta.layers set primary_key = null, feature_id_column = null where id = $1",
        [id],
      );
      const view = await json(await send(`/layers/${id}`));
      expect(view.layer).toMatchObject({ canEdit: false, editBlock: "no_feature_id" });
      const res = await send(`/layers/${id}/items`, {
        method: "POST",
        body: { geometry: null },
      });
      expect(res.status).toBe(409);
      expect((await json(res)).error).toBe("not_editable");
    });

    it("refuses while the layer's data is being replaced", async () => {
      const { id } = await schools();
      const job = randomUUID();
      await sql(
        `insert into karta.jobs (id, type, status, payload, layer_id)
         values ($1, 'vector_ingest', 'running', $2, $3)`,
        [job, JSON.stringify({ job_id: job }), id],
      );
      const view = await json(await send(`/layers/${id}`));
      expect(view.layer).toMatchObject({ canEdit: false, editBlock: "replace_active" });
      const res = await send(`/layers/${id}/items`, {
        method: "POST",
        body: { properties: { name: "R" }, geometry: null },
      });
      expect(res.status).toBe(409);
      expect(await json(res)).toMatchObject({
        error: "replace_active",
        message: "The layer's data is being replaced. Edit it once that finishes.",
      });
      await sql("update karta.jobs set status = 'succeeded' where id = $1", [job]);
      expect((await json(await send(`/layers/${id}`))).layer.canEdit).toBe(true);
    });
  });

  describe("fresh tiles after an edit (D-126)", () => {
    const jobsOf = async (layerId: string, type: string) =>
      (
        await sql(
          "select status::text, payload from karta.jobs where layer_id = $1 and type = $2 order by created_at",
          [layerId, type],
        )
      ).rows;

    it("records a stale purge for a cached layer", async () => {
      const { id } = await schools();
      await sql(
        "update karta.layers set mode = 'cached', cache_max_age_seconds = 3600 where id = $1",
        [id],
      );
      const enqueued = queue.enqueued.length;
      for (const name of ["one", "two"]) {
        const res = await send(`/layers/${id}/items`, {
          method: "POST",
          body: { properties: { name }, geometry: null },
        });
        expect(res.status).toBe(201);
      }
      const purges = await jobsOf(id, "tile_cache_purge");
      expect(purges).toHaveLength(1);
      expect(purges[0].payload).toMatchObject({ layer_id: id, scope: "stale" });
      expect(queue.enqueued.length).toBe(enqueued + 1);
    });

    it("records one queued build at the current build's maximum zoom for two edits", async () => {
      const { id } = await schools();
      const build = randomUUID();
      await sql(
        `insert into karta.builds (id, layer_id, format, storage_key, size, min_zoom, max_zoom)
         values ($1, $2, 'pmtiles', $3, 10, 0, 11)`,
        [build, id, `builds/${id}/${build}.pmtiles`],
      );
      await sql("update karta.layers set mode = 'published', current_build_id = $2 where id = $1", [
        id,
        build,
      ]);
      for (const name of ["one", "two"]) {
        const res = await send(`/layers/${id}/items`, {
          method: "POST",
          body: { properties: { name }, geometry: null },
        });
        expect(res.status).toBe(201);
      }
      const builds = await jobsOf(id, "vector_tile_build");
      expect(builds).toHaveLength(1);
      expect(builds[0]).toMatchObject({
        status: "queued",
        payload: { layer_id: id, max_zoom: 11 },
      });
      expect(queue.enqueued.filter((j) => j.input.layer_id === id)).toHaveLength(1);

      // Once that build runs, the next edit queues another.
      await sql("update karta.jobs set status = 'running' where layer_id = $1", [id]);
      await send(`/layers/${id}/items`, {
        method: "POST",
        body: { properties: { name: "three" }, geometry: null },
      });
      expect(await jobsOf(id, "vector_tile_build")).toHaveLength(2);
    });

    it("records nothing for a live layer", async () => {
      const { id } = await schools();
      await send(`/layers/${id}/items`, {
        method: "POST",
        body: { properties: { name: "live" }, geometry: null },
      });
      expect(await jobsOf(id, "vector_tile_build")).toHaveLength(0);
      expect(await jobsOf(id, "tile_cache_purge")).toHaveLength(0);
    });
  });
});
