import type { RowRule } from "@karta/job-types/row-rule";
import { VectorTile, type VectorTileLayer } from "@mapbox/vector-tile";
import { PgDialect } from "drizzle-orm/pg-core";
import { PbfReader } from "pbf";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type CachedLayer, loadCatalog } from "../catalog/cache.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { createJobService } from "../jobs/service.js";
import { createLayerRegistry } from "../registry/layers.js";
import { fakeQueue } from "../testing/fakes.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createLiveTileEngine, liveTileSql, THIN_ABOVE_ROWS } from "./live.js";
import type { TileEngine } from "./types.js";

const WORLD = 20037508.342789244;

/** The user's own data, created by the database owner. */
const USER_TABLES = `
  create schema city;

  -- One row per property type, plus a point outside the tiles we look at.
  create table city.places (
    id integer primary key,
    name text,
    small smallint,
    big bigint,
    price numeric(10, 2),
    ratio double precision,
    single real,
    active boolean,
    opened date,
    seen timestamptz,
    uid uuid,
    tags jsonb,
    labels text[],
    geom geometry(Point, 4326) not null
  );
  insert into city.places values
    (1, 'Berlin', 7, 9007199254740991, 12.50, 0.25, 1.5, true, '2024-05-01',
     '2024-05-01 12:00:00+00', '11111111-2222-3333-4444-555555555555',
     '{"kind": "capital", "rank": 1}', '{a,b}', ST_SetSRID(ST_MakePoint(13.4, 52.5), 4326)),
    (2, 'Denver', null, null, null, null, null, false, null, null, null, null, null,
     ST_SetSRID(ST_MakePoint(-105, 39.7), 4326));
  create view city.places_view as select id, name, geom from city.places;

  create table city.uuid_items (
    uid uuid primary key,
    label text,
    geom geometry(Point, 4326)
  );
  insert into city.uuid_items values
    ('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', 'one', ST_SetSRID(ST_MakePoint(13.4, 52.5), 4326));

  create table city."Weird Name" (
    "Key" integer primary key,
    "select" text,
    "the geom" geometry(Point, 4326)
  );
  insert into city."Weird Name" values (5, 'from', ST_SetSRID(ST_MakePoint(2.35, 48.85), 4326));

  -- Reaches the South Pole: a naive ST_Transform to 3857 has no finite answer.
  create table city.antarctica (id integer primary key, geom geometry(MultiPolygon, 4326));
  insert into city.antarctica values
    (1, 'SRID=4326;MULTIPOLYGON(((-180 -90, 180 -90, 180 -63, -180 -63, -180 -90)),
         ((-60 -62, -55 -62, -55 -60, -60 -60, -60 -62)))');

  -- Europe in Lambert azimuthal equal area, and a few places far from it.
  create table city.europe (id integer primary key, name text, geom geometry(Geometry, 3035));
  insert into city.europe
  select id, name, ST_Transform(g, 3035) from (values
    (1, 'Berlin', ST_SetSRID(ST_MakePoint(13.4, 52.5), 4326)),
    (2, 'Lisbon', ST_SetSRID(ST_MakePoint(-9.14, 38.72), 4326)),
    (3, 'Azores', ST_SetSRID(ST_MakePoint(-25.7, 37.7), 4326)),
    (4, 'Reykjavik', ST_SetSRID(ST_MakePoint(-21.9, 64.1), 4326)),
    (5, 'New York', ST_SetSRID(ST_MakePoint(-74, 40.7), 4326)),
    (6, 'Jakarta', ST_SetSRID(ST_MakePoint(106.8, -6.2), 4326)),
    (7, 'Paris area', ST_Buffer(ST_SetSRID(ST_MakePoint(2.35, 48.85), 4326), 0.2)),
    (8, 'Svalbard', ST_SetSRID(ST_MakePoint(15.6, 78.2), 4326))
  ) as v(id, name, g);

  -- Points on and around the edge between tiles 1/0/0 and 1/1/0.
  create table city.edges_3857 (id integer primary key, geom geometry(Point, 3857));
  insert into city.edges_3857 values
    (1, ST_SetSRID(ST_MakePoint(0, 10000000), 3857)),
    (2, ST_SetSRID(ST_MakePoint(${(WORLD / 4096) * 32}, 10000000), 3857)),
    (3, ST_SetSRID(ST_MakePoint(${(WORLD / 4096) * 100}, 10000000), 3857));
  create table city.edges_4326 (id integer primary key, geom geometry(Point, 4326));
  insert into city.edges_4326 select id, ST_Transform(geom, 4326) from city.edges_3857;

  -- Boxes that touch tiles which the shapes themselves don't reach, and a row without a shape.
  create table city.around (id integer primary key, geom geometry(Geometry, 4326));
  insert into city.around values
    (1, 'SRID=4326;LINESTRING(1 1, 1 60, 80 60)'),
    (2, null);

  -- Enough rows for the planner to prefer the index.
  create table city.many (id integer primary key, geom geometry(Point, 4326));
  insert into city.many
  select i, ST_SetSRID(ST_MakePoint(-10 + random() * 40, 35 + random() * 30), 4326)
  from generate_series(1, 50000) as i;
  create index many_geom_idx on city.many using gist (geom);
  create table city.many_3035 (id integer primary key, geom geometry(Point, 3035));
  insert into city.many_3035 select id, ST_Transform(geom, 3035) from city.many;
  create index many_3035_geom_idx on city.many_3035 using gist (geom);
  analyze city.many, city.many_3035;

  -- Small parcels that cover a square of one degree, and one large one, in three projections.
  create table city.parcels (id integer primary key, geom geometry(Polygon, 4326));
  insert into city.parcels
  select x * 200 + y + 1, ST_MakeEnvelope(10 + x * 0.005, 50 + y * 0.005, 10 + (x + 1) * 0.005, 50 + (y + 1) * 0.005, 4326)
  from generate_series(0, 199) x, generate_series(0, 199) y;
  insert into city.parcels values (50000, ST_MakeEnvelope(8, 50, 9, 51, 4326));
  create table city.parcels_3857 (id integer primary key, geom geometry(Polygon, 3857));
  insert into city.parcels_3857 select id, ST_Transform(geom, 3857) from city.parcels;
  create table city.parcels_3035 (id integer primary key, geom geometry(Polygon, 3035));
  insert into city.parcels_3035 select id, ST_Transform(geom, 3035) from city.parcels;
  analyze city.parcels, city.parcels_3857, city.parcels_3035;

  grant usage on schema city to karta_app;
  grant select on all tables in schema city to karta_app;
`;

/** XYZ tile containing a lon/lat. */
function tileOf(lon: number, lat: number, z: number): [number, number, number] {
  const n = 2 ** z;
  const r = (lat * Math.PI) / 180;
  const x = Math.floor(((lon + 180) / 360) * n);
  const y = Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n);
  return [z, x, y];
}

function decode(bytes: Uint8Array): VectorTile {
  return new VectorTile(new PbfReader(bytes));
}

function features(layer: VectorTileLayer | undefined) {
  if (!layer) return [];
  return Array.from({ length: layer.length }, (_, i) => layer.feature(i));
}

describe.skipIf(!adminUrl)("live tile engine (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let engine: TileEngine;
  const layers = new Map<string, CachedLayer>();

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    await testDb.query("superuser", USER_TABLES);
    db = createDb(testDb.urlFor("karta_app"), "5s");
    const registry = createLayerRegistry(db, {
      dataSchema: "karta_data",
      jobs: createJobService(db, fakeQueue()),
    });
    for (const table of [
      "places",
      "uuid_items",
      "Weird Name",
      "antarctica",
      "europe",
      "edges_3857",
      "edges_4326",
      "many",
      "many_3035",
      "around",
      "parcels",
      "parcels_3857",
      "parcels_3035",
    ]) {
      await registry.registerTable({ schema: "city", table });
    }
    await registry.registerTable({ schema: "city", table: "places_view", primaryKey: "id" });
    const catalog = await loadCatalog(db);
    for (const layer of catalog.layersById.values()) layers.set(layer.sourceTable ?? "", layer);
    engine = createLiveTileEngine(db);
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  function layer(table: string): CachedLayer {
    const l = layers.get(table);
    if (!l) throw new Error(`no layer for ${table}`);
    return l;
  }

  async function render(table: string, [z, x, y]: [number, number, number]) {
    const l = layer(table);
    const tile = decode(await engine.render(l, z, x, y));
    return features(tile.layers[l.slug]);
  }

  async function names(table: string, zxy: [number, number, number]) {
    return (await render(table, zxy)).map((f) => f.properties.name).sort();
  }

  it("names the MVT layer after the slug and writes every property type", async () => {
    const l = layer("places");
    const tile = decode(await engine.render(l, ...tileOf(13.4, 52.5, 10)));
    expect(Object.keys(tile.layers)).toEqual([l.slug]);
    const [berlin, ...rest] = features(tile.layers[l.slug]);
    expect(rest).toHaveLength(0);
    expect(berlin?.type).toBe(1); // Point
    expect(berlin?.id).toBe(1); // Integer primary key: the feature id, not a property.
    expect(berlin?.properties).toEqual({
      name: "Berlin", // text: string
      small: 7, // smallint: integer
      big: 9007199254740991, // bigint: integer
      price: "12.50", // numeric: its text output, a string
      ratio: 0.25, // double precision: double
      single: 1.5, // real: float
      active: true, // boolean: boolean
      opened: "2024-05-01", // date: text output
      // timestamptz: text output; the pool pins TimeZone=UTC (src/db/client.ts).
      seen: expect.stringMatching(/^2024-05-01 \d\d:00:00\+00$/),
      uid: "11111111-2222-3333-4444-555555555555", // uuid: text output
      tags: '{"kind": "capital", "rank": 1}', // jsonb: cast to text by the engine
      labels: "{a,b}", // text[]: array text output
    });
  });

  it("leaves null properties out", async () => {
    const [denver] = await render("places", tileOf(-105, 39.7, 8));
    expect(denver?.id).toBe(2);
    expect(denver?.properties).toEqual({ name: "Denver", active: false });
  });

  it("leaves out features outside the tile, and returns zero bytes for an empty tile", async () => {
    expect(await names("places", tileOf(13.4, 52.5, 3))).toEqual(["Berlin"]);
    expect(await names("places", [0, 0, 0])).toEqual(["Berlin", "Denver"]);
    const empty = await engine.render(layer("places"), ...tileOf(-150, -30, 5));
    expect(empty).toBeInstanceOf(Uint8Array);
    expect(empty.byteLength).toBe(0);
  });

  it("uses a uuid primary key as a property, not as the feature id", async () => {
    const [item] = await render("uuid_items", tileOf(13.4, 52.5, 6));
    expect(item?.id).toBeUndefined();
    expect(item?.properties).toEqual({ uid: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", label: "one" });
  });

  it("renders a view layer", async () => {
    const found = await render("places_view", tileOf(13.4, 52.5, 12));
    expect(found.map((f) => [f.id, f.properties])).toEqual([[1, { name: "Berlin" }]]);
  });

  it("quotes table and column names", async () => {
    const [f] = await render("Weird Name", tileOf(2.35, 48.85, 9));
    expect(f?.id).toBe(5);
    expect(f?.properties).toEqual({ select: "from" });
  });

  it("renders 4326 polygons that reach the pole without transform errors", async () => {
    for (const zxy of [
      [0, 0, 0],
      [1, 0, 1],
      [1, 1, 1],
      [2, 1, 3],
    ] as [number, number, number][]) {
      const found = await render("antarctica", zxy);
      expect(found, zxy.join("/")).toHaveLength(1);
      expect(found[0]?.type).toBe(3); // Polygon
      // Clipped to the tile and its buffer: no vertex runs off to infinity.
      for (const ring of found[0]?.loadGeometry() ?? []) {
        for (const p of ring) {
          expect(p.y).toBeGreaterThanOrEqual(-64);
          expect(p.y).toBeLessThanOrEqual(4096 + 64);
        }
      }
    }
    expect(await render("antarctica", [1, 0, 0])).toHaveLength(0);
    expect(await render("antarctica", [1, 1, 0])).toHaveLength(0);
  });

  it("renders a 3035 table at low zoom levels", async () => {
    const all = [
      "Azores",
      "Berlin",
      "Jakarta",
      "Lisbon",
      "New York",
      "Paris area",
      "Reykjavik",
      "Svalbard",
    ];
    expect(await names("europe", [0, 0, 0])).toEqual(all);
    // Paris area reaches 2.15°E: inside the 64-unit buffer (2.8° at zoom 1) of the western tile.
    expect(await names("europe", [1, 0, 0])).toEqual([
      "Azores",
      "Lisbon",
      "New York",
      "Paris area",
      "Reykjavik",
    ]);
    expect(await names("europe", [1, 1, 0])).toEqual(["Berlin", "Paris area", "Svalbard"]);
    expect(await names("europe", [1, 1, 1])).toEqual(["Jakarta"]);
    expect(await names("europe", [1, 0, 1])).toEqual([]);
    expect(await names("europe", [2, 1, 1])).toEqual(["Azores", "Lisbon", "New York", "Reykjavik"]);
    expect(await names("europe", [2, 2, 1])).toEqual(["Berlin", "Paris area"]);
    expect(await names("europe", [2, 2, 0])).toEqual(["Svalbard"]);
    expect(await names("europe", [2, 0, 1])).toEqual([]);
    expect(await names("europe", [2, 3, 2])).toEqual(["Jakarta"]);
  });

  it("renders a 3035 table at high zoom levels", async () => {
    expect(await names("europe", tileOf(13.4, 52.5, 14))).toEqual(["Berlin"]);
    expect(await names("europe", tileOf(-25.7, 37.7, 12))).toEqual(["Azores"]);
    // Inside the polygon, away from its edge: the polygon covers the whole tile.
    const [paris] = await render("europe", tileOf(2.35, 48.85, 13));
    expect(paris?.properties.name).toBe("Paris area");
    expect(paris?.type).toBe(3);
    expect(await names("europe", tileOf(13.4, 40, 14))).toEqual([]);
  });

  for (const table of ["edges_3857", "edges_4326"]) {
    it(`puts points on a tile edge and in the buffer into both tiles (${table})`, async () => {
      const ids = async (zxy: [number, number, number]) =>
        (await render(table, zxy)).map((f) => f.id).sort();
      expect(await ids([1, 0, 0])).toEqual([1, 2]);
      expect(await ids([1, 1, 0])).toEqual([1, 2, 3]);
      const west = await render(table, [1, 0, 0]);
      const onEdge = west.find((f) => f.id === 1)?.loadGeometry()[0]?.[0];
      expect(onEdge?.x).toBe(4096);
      const inBuffer = west.find((f) => f.id === 2)?.loadGeometry()[0]?.[0];
      expect(inBuffer?.x).toBe(4096 + 32);
      const east = await render(table, [1, 1, 0]);
      expect(east.find((f) => f.id === 1)?.loadGeometry()[0]?.[0]?.x).toBe(0);
    });
  }

  it("draws nothing, not an empty layer, where no shape reaches the tile", async () => {
    // Tile 3/5/3 lies inside the line's box, away from the line.
    const tile = await engine.render(layer("around"), 3, 5, 3);
    expect(tile).toHaveLength(0);
    // The line is there where it runs, and the row without a shape does no harm.
    expect((await render("around", tileOf(1.5, 59.9, 3))).map((f) => f.id)).toEqual([1]);
  });

  it("clips and transforms each row once", async () => {
    const dialect = new PgDialect();
    for (const table of ["places", "europe", "edges_3857"]) {
      const query = dialect.sqlToQuery(liveTileSql(layer(table), 3, 4, 2));
      const { rows } = await testDb.query(
        "superuser",
        `explain (verbose, format json) ${query.sql}`,
        query.params,
      );
      const plan = JSON.stringify(rows[0]["QUERY PLAN"]).toLowerCase();
      expect(plan.split("st_asmvtgeom(").length - 1, table).toBe(1);
    }
  });

  it("uses the GiST index of a large table at high zoom", async () => {
    const dialect = new PgDialect();
    for (const [table, index] of [
      ["many", "many_geom_idx"],
      ["many_3035", "many_3035_geom_idx"],
    ] as const) {
      const query = dialect.sqlToQuery(liveTileSql(layer(table), ...tileOf(13.4, 52.5, 14)));
      const { rows } = await testDb.query(
        "superuser",
        `explain (format json) ${query.sql}`,
        query.params,
      );
      const plan = JSON.stringify(rows[0]["QUERY PLAN"]);
      expect(plan, table).toContain(`"Index Name":"${index}"`);
      expect(plan, table).not.toContain('"Node Type":"Seq Scan"');
    }
    // And the tile is right: about 50000 / (40° × 30°) points per square degree.
    const found = await render("many", tileOf(13.4, 52.5, 8));
    expect(found.length).toBeGreaterThan(0);
  });

  describe("a large layer of small polygons (D-241)", () => {
    const tables = ["parcels", "parcels_3857", "parcels_3035"];
    const large = (table: string): CachedLayer => ({
      ...layer(table),
      estimatedRows: THIN_ABOVE_ROWS + 1,
    });
    const ids = async (of: CachedLayer, tile: [number, number, number], rule?: RowRule) =>
      features(decode(await engine.render(of, ...tile, rule)).layers[of.slug]).map((f) => f.id);

    it("knows the rows of a table that was analysed", () => {
      expect(layer("parcels").estimatedRows).toBe(40_001);
    });

    it.each(tables)("draws a few shapes of %s in place of all, without holes", async (table) => {
      const tile = tileOf(10.5, 50.5, 5);
      expect(await ids(layer(table), tile)).toHaveLength(40_001);
      const drawn = features(
        decode(await engine.render(large(table), ...tile)).layers[layer(table).slug],
      );
      expect(drawn.length).toBeGreaterThan(1000);
      expect(drawn.length).toBeLessThan(6000);
      expect(drawn.map((f) => f.id)).toContain(50000);
      // Together they cover what all of them do: 1 by 1 degree, in tile units.
      const area = drawn
        .filter((f) => f.id !== 50000)
        .map((f) => {
          const points = f.loadGeometry().flat();
          const [xs, ys] = [points.map((p) => p.x), points.map((p) => p.y)];
          return (Math.max(...xs) - Math.min(...xs)) * (Math.max(...ys) - Math.min(...ys));
        })
        .reduce((a, b) => a + b, 0);
      const side = 4096 / (360 / 2 ** 5);
      const all = side * (side / Math.cos((50.5 * Math.PI) / 180));
      expect(area / all).toBeGreaterThan(0.85);
      expect(area / all).toBeLessThan(1.2);
    });

    it.each(tables)("works for %s when one tile holds the world", async (table) => {
      const drawn = await ids(large(table), [0, 0, 0]);
      expect(drawn.length).toBeLessThan(10);
      expect(drawn.length).toBeGreaterThan(0);
    });

    it("draws every shape close up, at the layer's last zoom, and under a row rule", async () => {
      const close = tileOf(10.5, 50.5, 12);
      expect(await ids(large("parcels"), close)).toEqual(await ids(layer("parcels"), close));
      const tile = tileOf(10.5, 50.5, 5);
      expect(await ids({ ...large("parcels"), maxZoom: 5 }, tile)).toHaveLength(40_001);
      const rule: RowRule = { attr: "id", op: "lt", value: 11 };
      expect(await ids(large("parcels"), tile, rule)).toHaveLength(10);
    });
  });
});
