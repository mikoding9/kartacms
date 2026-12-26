import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CatalogCache, loadCatalog } from "../catalog/cache.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { ApiError } from "../errors.js";
import { createJobService } from "../jobs/service.js";
import { layerRoutes } from "../routes/layers.js";
import { asUser, testUser } from "../testing/as-user.js";
import { fakeQueue } from "../testing/fakes.js";
import { expectDocumented } from "../testing/openapi.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createLayerRegistry, type LayerRegistry, slugify } from "./layers.js";
import { styleFamily } from "./starting-styles.js";

/** The user's own data, created by the database owner, as in a real install. */
const USER_TABLES = `
  create schema city;
  create table city.parks (
    park_id integer generated always as identity primary key,
    name text not null,
    opened date,
    photo bytea,
    geom geometry(MultiPolygon, 3035) not null
  );
  insert into city.parks (name, geom) values
    ('North', ST_Multi(ST_Buffer(ST_Transform(ST_SetSRID(ST_MakePoint(106.8, -6.2), 4326), 3035), 500))),
    ('South', ST_Multi(ST_Buffer(ST_Transform(ST_SetSRID(ST_MakePoint(106.9, -6.3), 4326), 3035), 500)));
  create table city.stops (id bigint primary key, geom geometry(Point, 4326));
  insert into city.stops values (1, ST_SetSRID(ST_MakePoint(10, 50), 4326));
  create table city.no_pk (geom geometry(Point, 4326));
  create table city.no_srid (id int primary key, geom geometry);
  create table city.two_geoms (id int primary key, centre geometry(Point, 4326), area geometry(Polygon, 4326));
  create table city.composite (a int, b int, geom geometry(Point, 4326), primary key (a, b));
  create view city.stops_view as select id, geom from city.stops;
  create table city.secret (id int primary key, geom geometry(Point, 4326));
  create table city.no_geometry (id int primary key);
  grant usage on schema city to karta_app;
  grant select on city.parks, city.stops, city.no_pk, city.no_srid, city.two_geoms,
    city.composite, city.stops_view, city.no_geometry to karta_app;
`;

describe.skipIf(!adminUrl)("schema registry and catalog cache (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let registry: LayerRegistry;
  let cache: CatalogCache;
  let snapshotBefore: string;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    await testDb.query("superuser", USER_TABLES);
    snapshotBefore = await schemaSnapshot();
    db = createDb(testDb.urlFor("karta_app"), "5s");
    registry = createLayerRegistry(db, {
      dataSchema: "karta_data",
      jobs: createJobService(db, fakeQueue()),
    });
    // A long TTL, so only NOTIFY can explain a quick update.
    cache = new CatalogCache({
      load: () => loadCatalog(db),
      listenUrl: testDb.urlFor("karta_app"),
      ttlMs: 3_600_000,
    });
    await cache.start();
  });
  afterAll(async () => {
    await cache?.stop();
    await db?.$client.end();
    await testDb?.drop();
  });

  /** Definitions, indexes, triggers and grants of the user's tables (rule 1). */
  async function schemaSnapshot(): Promise<string> {
    const { rows } = await testDb.query(
      "superuser",
      `select c.relname, c.relacl::text, pg_get_viewdef(c.oid) as view,
         (select json_agg(a.attname || ' ' || format_type(a.atttypid, a.atttypmod) order by a.attnum)
          from pg_attribute a where a.attrelid = c.oid and a.attnum > 0) as cols,
         (select count(*) from pg_index i where i.indrelid = c.oid) as indexes,
         (select count(*) from pg_trigger t where t.tgrelid = c.oid) as triggers
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'city' order by c.relname`,
    );
    return JSON.stringify(rows);
  }

  /** Waits until the cache shows what we expect, failing after 2 s. */
  async function eventually<T>(read: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
    const deadline = Date.now() + 2000;
    for (;;) {
      const v = await read();
      if (ok(v) || Date.now() > deadline) return v;
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  const failure = (p: Promise<unknown>) =>
    p.then(
      () => {
        throw new Error("expected a RegistryError");
      },
      (e: unknown) => {
        if (!(e instanceof ApiError)) throw e;
        return { status: e.status, code: e.code };
      },
    );

  it("lists only what karta_app can read, with geometry, keys and attributes", async () => {
    const tables = await registry.listSources();
    expect(tables.map((t) => `${t.schema}.${t.table}`)).toEqual([
      "city.composite",
      "city.no_pk",
      "city.no_srid",
      "city.parks",
      "city.stops",
      "city.stops_view",
      "city.two_geoms",
    ]);
    const parks = tables.find((t) => t.table === "parks");
    expect(parks).toMatchObject({
      kind: "table",
      primaryKey: ["park_id"],
      geometryColumns: [{ name: "geom", type: "MultiPolygon", srid: 3035 }],
      attributes: [
        { name: "park_id", type: "integer" },
        { name: "name", type: "text" },
        { name: "opened", type: "date" },
      ],
    });
    expect(tables.find((t) => t.table === "stops_view")).toMatchObject({
      kind: "view",
      primaryKey: [],
    });
  });

  it("registers a table as a private live layer with its starting style", async () => {
    const layer = await registry.registerTable({ schema: "city", table: "parks" });
    expect(layer).toMatchObject({
      slug: "parks",
      title: "Parks",
      kind: "vector",
      sourceType: "postgis_table",
      mode: "live",
      visibility: "private",
      revision: 1,
      geometryColumn: "geom",
      geometryType: "MultiPolygon",
      srid: 3035,
      primaryKey: "park_id",
      attributes: [
        { name: "park_id", type: "integer" },
        { name: "name", type: "text" },
        { name: "opened", type: "date" },
      ],
    });
    // Extent in WGS84, around the two parks in Jakarta.
    const [w, s, e, n] = layer.extent ?? [];
    expect(w).toBeCloseTo(106.8, 1);
    expect(s).toBeCloseTo(-6.3, 1);
    expect(e).toBeCloseTo(106.9, 1);
    expect(n).toBeCloseTo(-6.2, 1);

    const { rows } = await testDb.query(
      "karta_app",
      "select s.name, s.spec from karta.styles s join karta.layers l on l.default_style_id = s.id where l.id = $1",
      [layer.id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].spec.layers.map((l: { type: string }) => l.type)).toEqual(["fill", "line"]);
  });

  it("shows a new layer in the catalog cache through NOTIFY", async () => {
    const layer = await registry.registerTable({
      schema: "city",
      table: "stops",
      title: "Bus stops",
    });
    expect(layer.slug).toBe("bus-stops");
    const cached = await eventually(
      () => cache.layerBySlug("bus-stops"),
      (l) => l !== undefined,
    );
    expect(cached).toMatchObject({ id: layer.id, srid: 4326, geometryType: "Point" });
    expect(cached).not.toHaveProperty("revision");
    // The default style and the basemaps come with the snapshot (no lookup per style request).
    const snapshot = await cache.current();
    expect(snapshot.defaultStyles.get(layer.id)?.layers[0]?.type).toBe("circle");
    expect(snapshot.basemaps.map((b) => [b.name, b.isDefault])).toEqual([
      ["OpenFreeMap Liberty", true],
      ["OpenFreeMap Dark", false],
      ["OpenFreeMap Positron", false],
    ]);
  });

  it("refuses what cannot be served, with a reason", async () => {
    expect(await failure(registry.registerTable({ schema: "city", table: "parks" }))).toEqual({
      status: 409,
      code: "already_registered",
    });
    expect(await failure(registry.registerTable({ schema: "city", table: "no_pk" }))).toEqual({
      status: 422,
      code: "primary_key_missing",
    });
    expect(await failure(registry.registerTable({ schema: "city", table: "no_srid" }))).toEqual({
      status: 422,
      code: "srid_unknown",
    });
    expect(await failure(registry.registerTable({ schema: "city", table: "composite" }))).toEqual({
      status: 422,
      code: "composite_primary_key",
    });
    expect(await failure(registry.registerTable({ schema: "city", table: "two_geoms" }))).toEqual({
      status: 400,
      code: "geometry_column_required",
    });
    expect(await failure(registry.registerTable({ schema: "city", table: "stops_view" }))).toEqual({
      status: 400,
      code: "primary_key_required",
    });
    // Not granted, or not there: the same answer, so nothing leaks.
    for (const table of ["secret", "missing", "no_geometry"]) {
      expect(await failure(registry.registerTable({ schema: "city", table }))).toEqual({
        status: 422,
        code: "table_not_found",
      });
    }
  });

  it("registers a view with a named key, and picks among geometry columns", async () => {
    const view = await registry.registerTable({
      schema: "city",
      table: "stops_view",
      primaryKey: "id",
    });
    expect(view).toMatchObject({ primaryKey: "id", slug: "stops-view" });
    const area = await registry.registerTable({
      schema: "city",
      table: "two_geoms",
      geometryColumn: "area",
    });
    expect(area).toMatchObject({ geometryColumn: "area", geometryType: "Polygon", extent: null });
  });

  it("bumps the revision on refresh, and never puts it in the cache", async () => {
    const layer = (await registry.list()).find((l) => l.slug === "parks");
    const { layer: refreshed } = await registry.refresh(layer?.id ?? "", null);
    expect(refreshed.revision).toBe(2);
  });

  it("updates metadata and visibility; a zoom-range change bumps the revision", async () => {
    const layer = (await registry.list()).find((l) => l.slug === "parks");
    const id = layer?.id ?? "";
    const before = layer?.revision ?? 0;
    const updated = await registry.update(
      id,
      {
        title: "City parks",
        description: "Parks maintained by the city",
        visibility: "public",
      },
      null,
    );
    expect(updated).toMatchObject({ title: "City parks", visibility: "public", revision: before });
    const cached = await eventually(
      () => cache.layerById(id),
      (l) => l?.visibility === "public",
    );
    expect(cached?.title).toBe("City parks");
    // Whether an admin lists it reaches /ogc/collections too (D-223).
    for (const listed of [false, true]) {
      await registry.setListed(id, listed);
      const after = await eventually(
        () => cache.layerById(id),
        (l) => l?.listed === listed,
      );
      expect(after?.listed).toBe(listed);
    }

    const zoomed = await registry.update(id, { minZoom: 2, maxZoom: 16 }, null);
    expect(zoomed).toMatchObject({ minZoom: 2, maxZoom: 16, revision: before + 1 });
    expect(await failure(registry.update(id, { minZoom: 17 }, null))).toEqual({
      status: 400,
      code: "invalid_zoom_range",
    });
    expect(await failure(registry.update(id, { maxZoom: 25 }, null))).toEqual({
      status: 400,
      code: "invalid_zoom_range",
    });
    expect(await failure(registry.update(id, { title: "  " }, null))).toEqual({
      status: 400,
      code: "invalid_title",
    });
    // Back to what later tests expect.
    await registry.update(
      id,
      { title: "Parks", visibility: "private", minZoom: 0, maxZoom: 22 },
      null,
    );
  });

  it("removes a layer and its styles, and the cache drops it", async () => {
    const layer = (await registry.list()).find((l) => l.slug === "bus-stops");
    await registry.remove(layer?.id ?? "", null);
    expect(
      await eventually(
        () => cache.layerBySlug("bus-stops"),
        (l) => l === undefined,
      ),
    ).toBeUndefined();
    const { rows } = await testDb.query(
      "karta_app",
      "select count(*)::int as n from karta.styles where layer_id = $1",
      [layer?.id],
    );
    expect(rows[0].n).toBe(0);
    expect(await failure(registry.get(layer?.id ?? ""))).toEqual({
      status: 404,
      code: "layer_not_found",
    });
  });

  it("reconnects its listener and catches up on what it missed", async () => {
    await testDb.query(
      "superuser",
      "select pg_terminate_backend(pid) from pg_stat_activity where application_name = 'karta-app catalog listener' and datname = current_database()",
    );
    await eventually(
      async () => cache.listening,
      (v) => !v,
    );
    // Written while the listener is down: no notification reaches the cache.
    await testDb.query(
      "karta_app",
      "update karta.layers set title = 'Green spaces' where slug = 'parks'",
    );
    const layer = await eventually(
      () => cache.layerBySlug("parks"),
      (l) => l?.title === "Green spaces",
    );
    expect(layer?.title).toBe("Green spaces");
    expect(cache.listening).toBe(true);
  });

  it("slugs and style families in SQL follow the TypeScript rules (D-058)", async () => {
    const texts = [
      "Country_Borders",
      "Jalan Raya — Jakarta",
      "Ñandú café",
      "___",
      "a".repeat(80),
      "Ünïcödé 2024!",
    ];
    const { rows } = await testDb.query(
      "karta_app",
      "select t, karta.slugify(t) as slug from unnest($1::text[]) as t",
      [texts],
    );
    for (const row of rows) expect(row.slug).toBe(slugify(row.t));
    const types = [
      "Point",
      "MultiPointZ",
      "LineStringM",
      "MultiLineString",
      "CompoundCurve",
      "MultiPolygonZM",
      "CurvePolygon",
      "Geometry",
      "GeometryCollection",
    ];
    const families = await testDb.query(
      "karta_app",
      "select t, karta.style_family(t) as family from unnest($1::text[]) as t",
      [types],
    );
    for (const row of families.rows) expect(row.family).toBe(styleFamily(row.t));
  });

  it("answers the layer API as the reference describes (D-109)", async () => {
    await testDb.query(
      "superuser",
      `create schema docs;
       create table docs.trees (id integer primary key, species text, geom geometry(Point, 4326));
       insert into docs.trees values (1, 'Oak', ST_SetSRID(ST_MakePoint(10, 50), 4326));
       grant usage on schema docs to karta_app;
       grant select on docs.trees to karta_app;`,
    );
    const { rows } = await testDb.query(
      "superuser",
      `insert into karta.users (name, email, role)
       values ('Ada', 'ada@example.test', 'admin') returning id`,
    );
    const api = asUser(testUser({ id: rows[0].id }), layerRoutes(registry));

    const sources = await api("/sources/postgis");
    expect(sources.status).toBe(200);
    expectDocumented("listPostgisSources", 200, sources.body);

    const created = await api("/layers", "POST", { schema: "docs", table: "trees" });
    expect(created.status).toBe(201);
    expectDocumented("registerLayer", 201, created.body);
    const id = (created.body as { layer: { id: string } }).layer.id;
    // A table: its primary key says that the key is unique, so nothing was checked.
    expect(created.body).toEqual({
      ...((await api(`/layers/${id}`)).body as object),
      keyCheck: null,
    });

    const list = await api("/layers");
    expectDocumented("listLayers", 200, list.body);
    const one = await api(`/layers/${id}`);
    expectDocumented("getLayer", 200, one.body);

    const changed = await api(`/layers/${id}`, "PATCH", {
      description: "Street trees",
      mode: "cached",
      cacheMaxAgeSeconds: 600,
    });
    expect(changed.status).toBe(200);
    expectDocumented("updateLayer", 200, changed.body);
    // One layer object (D-111): a change answers exactly what a read answers.
    expect(changed.body).toEqual((await api(`/layers/${id}`)).body);
    expect(changed.body).toMatchObject({ layer: { access: null, canExport: true } });
    expectDocumented(
      "getLayerFeatureSettings",
      200,
      (await api(`/layers/${id}/feature-settings`)).body,
    );
    const refreshed = await api(`/layers/${id}/refresh`, "POST");
    expectDocumented("refreshLayer", 200, refreshed.body);
    const { columns, keyCheck, ...refreshedLayer } = refreshed.body as {
      columns: unknown;
      keyCheck: unknown;
    };
    expect(refreshedLayer).toEqual((await api(`/layers/${id}`)).body);
    expect(keyCheck).toBeNull();
    expect(columns).toMatchObject({ added: [], removed: [] });

    const emptied = await api(`/layers/${id}/cache`, "DELETE");
    expect(emptied.status).toBe(202);
    expectDocumented("emptyLayerCache", 202, emptied.body);
    // The purge job now shows as the cache's last purge.
    expectDocumented("getLayerCache", 200, (await api(`/layers/${id}/cache`)).body);

    const published = await api(`/layers/${id}/publish`, "POST");
    expect(published.status).toBe(202);
    expectDocumented("publishLayer", 202, published.body);
    // No build yet; the queued build job is the active one.
    const builds = await api(`/layers/${id}/builds`);
    expectDocumented("listLayerBuilds", 200, builds.body);
    expect(builds.body).toMatchObject({ builds: [], activeJob: { type: "vector_tile_build" } });

    expect((await api(`/layers/${id}`, "DELETE")).status).toBe(200);
  });

  it("never altered the user's tables (rule 1)", async () => {
    expect(await schemaSnapshot()).toBe(snapshotBefore);
  });

  it("brings saved field settings to a running cache through NOTIFY (D-158)", async () => {
    await testDb.query(
      "superuser",
      `create table city.signs (id integer primary key, name text, geom geometry(Point, 4326));
       grant select on city.signs to karta_app`,
    );
    const { id } = await registry.registerTable({ schema: "city", table: "signs" });
    // The cache holds the layer without settings first.
    const cached = await eventually(() => cache.layerById(id), Boolean);
    expect(cached?.fields).toEqual([]);
    const fields = [{ name: "name", label: "Sign" }];
    await registry.update(id, { fields, popupTitle: "name" }, null);
    const after = await eventually(
      () => cache.layerById(id),
      (l) => l?.popupTitle === "name",
    );
    expect(after).toMatchObject({ fields, popupTitle: "name" });
  });
});
