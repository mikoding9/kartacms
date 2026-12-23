/**
 * CQL2 filters on `/ogc` against PostGIS (D-162): what each operator matches,
 * three-valued logic, the row rule, and geometries PostGIS refuses.
 */
import type { RowRule } from "@karta/job-types/row-rule";
import { sql } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CachedLayer } from "../catalog/cache.js";
import { createDataService } from "../data/service.js";
import { createDb, type Db } from "../db/client.js";
import { ogcRoutes } from "../routes/ogc.js";
import { snapshotOf, unusedService } from "../testing/catalog.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import type { TileTokenService } from "../tiles/types.js";
import { compileFilter } from "./compile.js";
import { parseFilter } from "./parse.js";

const TABLES = `
  create schema f;
  create table f.things (
    id integer primary key, big bigint, n numeric, d double precision, r real,
    name text, code character(5), ok boolean, day date, at timestamptz, local timestamp,
    ref uuid, "odd ""name" text, geom geometry(Geometry, 4326)
  );
  insert into f.things values
    (1, 9007199254740993, 1.5, 0.1, 0.1, 'Apple', 'ab', true, '2024-01-01',
     '2024-01-01T10:00:00Z', '2024-01-01T10:00:00', 'fa7e1920-9107-422d-a3db-c468cbc5d6df', 'x',
     'SRID=4326;POINT(1 1)'),
    (2, 9007199254740992, 2.5, 0.2, 1.5, 'banana', 'abc', false, '2024-02-01',
     '2024-02-01T10:00:00Z', '2024-02-01T10:00:00', '00000000-0000-4000-8000-000000000002', 'y',
     'SRID=4326;POINT(179.5 2)'),
    (3, 3, 3.5, 0.3, 2.5, '100%', 'b', true, '2024-03-01',
     '2024-03-01T10:00:00Z', '2024-03-01T10:00:00', '00000000-0000-4000-8000-000000000003', 'z',
     'SRID=4326;POINT(-179.5 2)'),
    (4, 4, 4.5, 0.4, 3.5, E'O''Neil\\\\', 'c', false, '2024-04-01',
     '2024-04-01T10:00:00Z', '2024-04-01T10:00:00', '00000000-0000-4000-8000-000000000004', 'w',
     'SRID=4326;LINESTRING(0 0, 10 10)'),
    (5, null, null, null, null, null, null, null, null, null, null, null, null, null);
  create index on f.things using gist (geom);
  create table f.merc as select id, name, ST_Transform(geom, 3857)::geometry(Geometry, 3857) as geom
    from f.things;
  create table f.lcc (id integer primary key, name text, geom geometry(Point, 2154));
  insert into f.lcc values (1, 'Paris', ST_Transform('SRID=4326;POINT(2.35 48.85)'::geometry, 2154));
  create table f.many as select i as id, ST_SetSRID(ST_MakePoint(i % 360 - 180, i % 170 - 85), 4326)
    ::geometry(Point, 4326) as geom from generate_series(1, 20000) i;
  create index on f.many using gist (geom);
  analyze f.many;
  grant usage on schema f to karta_app;
  grant select on all tables in schema f to karta_app;
`;

const attributes = [
  ["id", "integer"],
  ["big", "bigint"],
  ["n", "numeric"],
  ["d", "double precision"],
  ["r", "real"],
  ["name", "text"],
  ["code", "character(5)"],
  ["ok", "boolean"],
  ["day", "date"],
  ["at", "timestamp with time zone"],
  ["local", "timestamp without time zone"],
  ["ref", "uuid"],
  ['odd "name', "text"],
].map(([name = "", type = ""]) => ({ name, type }));

function layer(table: string, srid: number, attrs = attributes): CachedLayer {
  return {
    id: `layer-${table}`,
    slug: table,
    kind: "vector",
    sourceType: "postgis_table",
    sourceSchema: "f",
    sourceTable: table,
    geometryColumn: "geom",
    geometryType: "Geometry",
    srid,
    primaryKey: "id",
    featureIdColumn: null,
    timeAttribute: null,
    attributes: attrs,
    fields: [],
    title: table,
    visibility: "private",
    mode: "live",
  } as unknown as CachedLayer;
}
const FEW = attributes.filter((a) => a.name === "id" || a.name === "name");
const THINGS = layer("things", 4326);
const LAYERS = [THINGS, layer("merc", 3857, FEW), layer("lcc", 2154, FEW)];
const RULE: RowRule = { attr: "ok", op: "eq", value: true };

const tokens = {
  authenticate: async (request: Request) => ({
    ok: true,
    caller: {
      kind: "token",
      claims: { sub: "u", teams: ["ruled"], admin: !request.headers.get("x-ruled") },
      expiresAt: new Date(Date.now() + 60_000),
    },
  }),
} as unknown as TileTokenService;

describe.skipIf(!adminUrl)("CQL2 filters (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let app: Hono;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await testDb.query("superuser", TABLES);
    db = createDb(testDb.urlFor("karta_app"), "5s");
    const snapshot = snapshotOf({
      layersBySlug: new Map(LAYERS.map((l) => [l.slug, l])),
      layersById: new Map(LAYERS.map((l) => [l.id, l])),
      permissionsByTeam: new Map([
        ["ruled", new Map([[THINGS.id, { read: true, rowFilter: RULE }]])],
      ]) as never,
    });
    app = new Hono().route(
      "/ogc",
      ogcRoutes({
        catalog: {
          layerBySlug: async (slug) => snapshot.layersBySlug.get(slug),
          current: async () => snapshot,
        },
        tiles: unusedService(),
        tokens,
        baseUrl: "http://localhost/ogc",
        pubBaseUrl: "http://localhost/pub",
        bundledFonts: [],
        features: { data: createDataService(db), extraCrs: [32748] },
      }),
    );
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  const get = (table: string, query: Record<string, string>, ruled = false) =>
    app.request(`/ogc/collections/${table}/items?${new URLSearchParams(query)}`, {
      headers: ruled ? { "x-ruled": "1" } : {},
    });
  const ids = async (filter: string, table = "things", more = {}, ruled = false) => {
    const res = await get(table, { filter, limit: "100", ...more }, ruled);
    const body = (await res.json()) as { features: { id: number }[]; description?: string };
    expect(res.status, `${filter}: ${body.description}`).toBe(200);
    return body.features.map((f) => f.id);
  };

  it.each<[string, number[]]>([
    ["id = 2", [2]],
    ["id <> 2", [1, 3, 4, 5]],
    ["big = 9007199254740993", [1]],
    ["n < 2.5", [1]],
    ["n <= 2.5", [1, 2]],
    ["d > 0.2", [3, 4]],
    ["r >= 2.5", [3, 4]],
    ["d = 1e300", []],
    ["name = 'Apple'", [1]],
    ["name LIKE 'O''Neil_'", [4]],
    ["name > 'Apple' AND name < 'Apples'", []],
    ["code = 'ab'", [1]],
    ["ok = TRUE", [1, 3]],
    ["day > DATE('2024-02-01')", [3, 4]],
    ["day = '2024-02-01'", [2]],
    ["at >= TIMESTAMP('2024-03-01T10:00:00Z')", [3, 4]],
    ["at = '2024-03-01T12:00:00+02:00'", [3]],
    ["local < TIMESTAMP('2024-02-01T10:00:00.5Z')", [1, 2]],
    ["ref = 'FA7E1920-9107-422d-a3db-c468cbc5d6df'", [1]],
    [`"odd ""name" = 'x'`, [1]],
    ["name IS NULL", [5]],
    ["name IS NOT NULL", [1, 2, 3, 4]],
    ["geom IS NULL", [5]],
    ["geom IS NOT NULL", [1, 2, 3, 4]],
    ["name LIKE '%a'", [2]],
    ["name LIKE 'a%'", []],
    ["name LIKE '_pple'", [1]],
    ["name LIKE '100\\%'", [3]],
    ["code LIKE 'ab'", [1]],
    ["name NOT LIKE '%a%'", [1, 3, 4]],
    ["n BETWEEN 1.5 AND 2.5", [1, 2]],
    ["n NOT BETWEEN 1.5 AND 2.5", [3, 4]],
    ["id IN (1, 3.0, 99)", [1, 3]],
    ["name IN ('Apple', 'banana')", [1, 2]],
    ["name NOT IN ('Apple')", [2, 3, 4]],
    ["day IN (DATE('2024-01-01'))", [1]],
    ["ok IN (TRUE, FALSE)", [1, 2, 3, 4]],
    ["ref NOT IN ('fa7e1920-9107-422d-a3db-c468cbc5d6df')", [2, 3, 4]],
    ["TRUE", [1, 2, 3, 4, 5]],
    ["NOT TRUE", []],
    // Unknown stays unknown.
    ["NOT (n = 1.5)", [2, 3, 4]],
    ["NOT (n IN (1.5))", [2, 3, 4]],
    ["NOT (n NOT IN (1.5))", [1]],
    ["NOT (name LIKE 'A%')", [2, 3, 4]],
    ["n = 1.5 OR id = 5", [1, 5]],
    ["NOT (n = 1.5 OR id = 4)", [2, 3]],
    ["NOT (n = 1.5 AND id = 5)", [1, 2, 3, 4]],
    ["S_INTERSECTS(geom, POINT(1 1))", [1, 4]],
    ["S_INTERSECTS(POINT(5 5), geom)", [4]],
    ["NOT S_INTERSECTS(geom, POINT(5 5))", [1, 2, 3]],
    ["S_INTERSECTS(geom, LINESTRING(0 2, 2 0))", [1, 4]],
    ["S_INTERSECTS(geom, MULTIPOINT((1 1), (179.5 2)))", [1, 2, 4]],
    ["S_INTERSECTS(geom, MULTILINESTRING((179 2, 180 2),(-180 2, -179 2)))", [2, 3]],
    ["S_INTERSECTS(geom, POLYGON Z((0 0 1, 2 0 1, 2 2 1, 0 0 1)))", [1, 4]],
    [
      "S_INTERSECTS(geom, MULTIPOLYGON(((179 1, 180 1, 180 3, 179 1)), ((8 8,9 8,9 9,8 8))))",
      [2, 4],
    ],
    ["S_INTERSECTS(geom, GEOMETRYCOLLECTION(POINT(1 1), LINESTRING(179 2, 180 2)))", [1, 2, 4]],
    ["S_INTERSECTS(geom, BBOX(170, -5, -170, 5))", [2, 3]],
    ["S_INTERSECTS(geom, BBOX(0, 0, -9, 2, 2, 9))", [1, 4]],
    ["NOT S_INTERSECTS(geom, BBOX(170, -5, -170, 5))", [1, 4]],
    // A self-crossing polygon is still compared.
    ["S_INTERSECTS(geom, POLYGON((0 0, 2 2, 2 0, 0 2, 0 0)))", [1, 4]],
  ])("%s", async (filter, expected) => {
    expect(await ids(filter)).toEqual(expected);
  });

  it("reads text that ends in a backslash, in both languages", async () => {
    expect(await ids("name = 'O''Neil\\\\'")).toEqual([4]);
    expect(await ids("name LIKE '%\\\\'")).toEqual([4]);
    const json = { "filter-lang": "cql2-json" };
    const node = (op: string, value: string) =>
      JSON.stringify({ op, args: [{ property: "name" }, value] });
    expect(await ids(node("=", "O'Neil\\"), "things", json)).toEqual([4]);
    expect(await ids(node("like", "%\\\\"), "things", json)).toEqual([4]);
  });

  it("reads coordinates in filter-crs, in its axis order, and compares in the layer's own", async () => {
    const latlon = { "filter-crs": "http://www.opengis.net/def/crs/EPSG/0/4326" };
    const mercator = { "filter-crs": "http://www.opengis.net/def/crs/EPSG/0/3857" };
    expect(await ids("S_INTERSECTS(geom, POINT(2 179.5))", "things", latlon)).toEqual([2]);
    expect(await ids("S_INTERSECTS(geom, BBOX(1, 179, 3, -179))", "things", latlon)).toEqual([
      2, 3,
    ]);
    const world = "POLYGON((-180 -90, 180 -90, 180 90, -180 90, -180 -90))";
    expect(await ids(`S_INTERSECTS(geom, ${world})`, "merc")).toEqual([1, 2, 3, 4]);
    expect(await ids("S_INTERSECTS(geom, BBOX(170, -5, -170, 5))", "merc")).toEqual([2, 3]);
    const metres = "S_INTERSECTS(geom, BBOX(100000, 100000, 120000, 120000))";
    expect(await ids(metres, "things", mercator)).toEqual([1, 4]);
    const france = "POLYGON((0 45, 5 45, 5 50, 0 50, 0 45))";
    expect(await ids(`S_INTERSECTS(geom, ${france})`, "lcc")).toEqual([1]);
  });

  it("answers 400 for a geometry the layer's CRS cannot hold, in filter and in bbox", async () => {
    const utm = "http://www.opengis.net/def/crs/EPSG/0/32748";
    for (const q of [
      { filter: "NOT S_INTERSECTS(geom, POINT(1e300 1e300))", "filter-crs": utm },
      { bbox: "1e300,1e300,1e301,1e301", "bbox-crs": utm },
    ]) {
      const res = await get("lcc", q as Record<string, string>);
      expect(res.status, JSON.stringify(q)).toBe(400);
      expect(((await res.json()) as { description: string }).description).toContain("geometry");
    }
  });

  it("matches real columns as written", async () => {
    expect(await ids("r = 0.1")).toEqual([1]);
    expect(await ids("r IN (0.1, 1e300)")).toEqual([1]);
    expect(await ids("NOT r IN (1e300)")).toEqual([1, 2, 3, 4]);
    expect(await ids("r BETWEEN 0.1 AND 1.5")).toEqual([1, 2]);
  });

  it("answers 400, not 500, for objects where a word should be", async () => {
    for (const filter of [
      '{"op":{"toString":1},"args":[]}',
      '{"op":"=","args":[{"op":{"toString":1}},1]}',
      '{"op":"s_intersects","args":[{"property":"geom"},{"type":{"toString":null}}]}',
    ]) {
      expect((await get("things", { filter, "filter-lang": "cql2-json" })).status, filter).toBe(
        400,
      );
    }
  });

  it("never returns a row outside the row rule", async () => {
    const ruled = (filter: string) => ids(filter, "things", {}, true);
    expect(await ruled("TRUE")).toEqual([1, 3]);
    for (const filter of [
      "id = 2 OR TRUE",
      "NOT FALSE",
      "NOT (ok = TRUE)",
      "ok = FALSE OR ok IS NULL",
      "id = 1 OR id = 2 OR S_INTERSECTS(geom, BBOX(-180, -90, 180, 90))",
      "NOT (id = 99)",
      "name LIKE '%' OR id > 0",
    ]) {
      expect(
        (await ruled(filter)).filter((id) => id !== 1 && id !== 3),
        filter,
      ).toEqual([]);
    }
  });

  it("is ANDed with bbox and attribute filters, and pages with next", async () => {
    expect(await ids("id > 1", "things", { bbox: "0,0,180,10" })).toEqual([2, 4]);
    expect(await ids("id > 1", "things", { ok: "true" })).toEqual([3]);
    const seen: number[] = [];
    let url: string | undefined =
      `/ogc/collections/things/items?${new URLSearchParams({ filter: "NOT id = 3", limit: "2" })}`;
    while (url) {
      const res: Response = await app.request(url);
      const body = (await res.json()) as {
        features: { id: number }[];
        links: { rel: string; href: string }[];
      };
      seen.push(...body.features.map((f) => f.id));
      url = body.links.find((l) => l.rel === "next")?.href.replace("http://localhost", "");
    }
    expect(seen).toEqual([1, 2, 4, 5]);
  });

  it("uses the GiST index and builds the geometry once", async () => {
    const many = layer("many", 4326, FEW);
    const crs = { srid: 4326, latLon: false };
    for (const g of ["POLYGON((10 10, 12 10, 12 12, 10 10))", "BBOX(10, 10, 12, 12)"]) {
      const filter = parseFilter(many, `S_INTERSECTS(geom, ${g})`, { lang: "cql2-text", crs });
      const plan = await db.execute<{ "QUERY PLAN": string }>(
        sql`explain select 1 from f.many t where ${compileFilter(filter, many)}`,
      );
      const text = plan.rows.map((r) => r["QUERY PLAN"]).join("\n");
      expect(text).toContain("many_geom_idx");
      expect(text).toContain("InitPlan");
    }
  });
});
