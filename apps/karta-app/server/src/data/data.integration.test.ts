import { PgDialect } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type CachedLayer, loadCatalog } from "../catalog/cache.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { createJobService } from "../jobs/service.js";
import { createLayerRegistry } from "../registry/layers.js";
import { fakeQueue } from "../testing/fakes.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { CRS84, epsgUri, isGeographic, type ParsedCrs, parseCrs, validateExtraCrs } from "./crs.js";
import { type Cursor, decodeCursor } from "./cursor.js";
import { datetimeRule, equalityRule } from "./params.js";
import { type FeatureQuery, featuresSql } from "./query.js";
import { createDataService, type DataService } from "./service.js";

/** The user's own data, created by the database owner. */
const USER_TABLES = `
  create schema city;

  -- 24 points on a grid, a point with known values, and a row without geometry.
  create table city.pts (
    id integer primary key,
    name text,
    big bigint,
    price numeric(10, 2),
    active boolean,
    opened date,
    seen timestamptz,
    tags jsonb,
    labels text[],
    code text not null unique,
    uid uuid not null,
    alt integer unique,
    geom geometry(Point, 4326)
  );
  create unique index pts_uid_key on city.pts (uid);
  insert into city.pts
  select i, 'p' || i, i * 1000, i * 1.5, i % 2 = 0, date '2024-01-01' + i,
    timestamptz '2024-01-01 00:00:00+00' + make_interval(days => i),
    jsonb_build_object('i', i), array['a', i::text], 'c' || i, md5(i::text)::uuid, i,
    ST_SetSRID(ST_MakePoint(10 + (i - 1) % 6, 45 + (i - 1) / 6), 4326)
  from generate_series(1, 24) as i;
  insert into city.pts values
    (25, 'Berlin', 9007199254740993, 12.50, true, '2024-05-01', '2024-05-01 12:00:00+00',
     '{"kind": "capital", "rank": 1}', '{a,b}', 'berlin', '11111111-2222-3333-4444-555555555555',
     null, ST_SetSRID(ST_MakePoint(13.123456789, 52.987654321), 4326)),
    (26, 'nowhere', null, null, null, null, null, null, null, 'nowhere',
     '22222222-2222-3333-4444-555555555555', null, null);

  create table city.pts_3857 (id integer primary key, name text, geom geometry(Point, 3857));
  insert into city.pts_3857 select id, name, ST_Transform(geom, 3857) from city.pts where geom is not null;

  -- Around Jakarta, in UTM zone 48S.
  create table city.pts_utm (id integer primary key, name text, geom geometry(Point, 32748));
  insert into city.pts_utm
  select id, name, ST_Transform(g, 32748) from (values
    (1, 'Jakarta', ST_SetSRID(ST_MakePoint(106.8, -6.2), 4326)),
    (2, 'Bogor', ST_SetSRID(ST_MakePoint(106.8, -6.6), 4326)),
    (3, 'Bandung', ST_SetSRID(ST_MakePoint(107.6, -6.9), 4326))
  ) as v(id, name, g);

  -- A numeric key cannot be a feature id (D-089): paged by offset.
  create table city.nokey (key numeric primary key, name text, geom geometry(Point, 4326));
  insert into city.nokey
  select i + 0.5, 'n' || i, ST_SetSRID(ST_MakePoint(i, 0), 4326) from generate_series(1, 23) as i;

  create table city.dateline (id integer primary key, name text, geom geometry(Point, 4326));
  insert into city.dateline values
    (1, 'east', ST_SetSRID(ST_MakePoint(179.5, 0), 4326)),
    (2, 'west', ST_SetSRID(ST_MakePoint(-179.5, 0), 4326)),
    (3, 'greenwich', ST_SetSRID(ST_MakePoint(0, 0), 4326));

  analyze city.pts;

  grant usage on schema city to karta_app;
  grant select on all tables in schema city to karta_app;
`;

const EPSG4326: ParsedCrs = { srid: 4326, latLon: true };
const WGS84: ParsedCrs = { srid: 4326, latLon: false };
const MERCATOR: ParsedCrs = { srid: 3857, latLon: false };

interface Feature {
  type: "Feature";
  id?: number | string;
  geometry: { type: string; coordinates: number[] } | null;
  properties: Record<string, unknown>;
}

describe.skipIf(!adminUrl)("data service (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let data: DataService;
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
    for (const table of ["pts", "pts_3857", "pts_utm", "nokey", "dateline"]) {
      await registry.registerTable({ schema: "city", table });
    }
    const catalog = await loadCatalog(db);
    for (const layer of catalog.layersById.values()) layers.set(layer.sourceTable ?? "", layer);
    data = createDataService(db);
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  function layer(table: string, over: Partial<CachedLayer> = {}): CachedLayer {
    const l = layers.get(table);
    if (!l) throw new Error(`no layer for ${table}`);
    return { ...l, ...over };
  }

  function q(table: string | CachedLayer, over: Partial<FeatureQuery> = {}): FeatureQuery {
    return {
      layer: typeof table === "string" ? layer(table) : table,
      rowFilter: null,
      filters: [],
      limit: 100,
      crs: WGS84,
      ...over,
    };
  }

  async function page(query: FeatureQuery) {
    const result = await data.features(query);
    const features = JSON.parse(result.featuresJson) as Feature[];
    expect(result.numberReturned).toBe(features.length);
    return { ...result, features };
  }

  const cursor = (text: string | undefined): Cursor => {
    const c = text ? decodeCursor(text) : undefined;
    if (!c) throw new Error("no cursor");
    return c;
  };

  async function all(query: FeatureQuery): Promise<Feature[]> {
    return (await page(query)).features;
  }

  const ids = (features: Feature[]) => features.map((f) => f.id);
  const names = (features: Feature[]) => features.map((f) => f.properties.name).sort();

  it("pages to the end by keyset, without duplicates or gaps, and back with prev", async () => {
    const seen: Feature[][] = [];
    let next: string | undefined;
    let prev: string | undefined;
    do {
      const p = await page(q("pts", { limit: 7, ...(next ? { cursor: cursor(next) } : {}) }));
      if (seen.length === 0) expect(p.prev).toBeUndefined();
      else expect(p.prev).toBeDefined();
      seen.push(p.features);
      next = p.next;
      prev = p.prev;
    } while (next);
    expect(seen.map((s) => s.length)).toEqual([7, 7, 7, 5]);
    expect(seen.flat().map((f) => f.id)).toEqual(Array.from({ length: 26 }, (_, i) => i + 1));

    // Back from the last page: the third, then the second, then the first.
    const third = await page(q("pts", { limit: 7, cursor: cursor(prev) }));
    expect(ids(third.features)).toEqual(ids(seen[2] ?? []));
    expect(third.next).toBeDefined();
    const second = await page(q("pts", { limit: 7, cursor: cursor(third.prev) }));
    expect(ids(second.features)).toEqual(ids(seen[1] ?? []));
    const first = await page(q("pts", { limit: 7, cursor: cursor(second.prev) }));
    expect(ids(first.features)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(first.prev).toBeUndefined();
    // And forward again from there.
    const again = await page(q("pts", { limit: 7, cursor: cursor(first.next) }));
    expect(ids(again.features)).toEqual(ids(seen[1] ?? []));
  });

  it("pages by keyset on a text or uuid feature id", async () => {
    for (const column of ["code", "uid"]) {
      const l = layer("pts", { featureIdColumn: column });
      const got: (string | number | undefined)[] = [];
      let next: string | undefined;
      do {
        const p = await page(q(l, { limit: 10, ...(next ? { cursor: cursor(next) } : {}) }));
        got.push(...ids(p.features));
        next = p.next;
      } while (next);
      expect(got).toHaveLength(26);
      expect(new Set(got).size).toBe(26);
      expect(got.every((id) => typeof id === "string")).toBe(true);
    }
  });

  it("pages by offset without a feature id; features carry no id", async () => {
    const got: Feature[] = [];
    let next: string | undefined;
    let pages = 0;
    do {
      const p = await page(q("nokey", { limit: 5, ...(next ? { cursor: cursor(next) } : {}) }));
      got.push(...p.features);
      if (pages > 0) expect(cursor(p.prev)).toEqual({ o: (pages - 1) * 5 });
      next = p.next;
      pages++;
    } while (next);
    expect(pages).toBe(5);
    expect(got).toHaveLength(23);
    // In key order: stable from page to page.
    expect(got.map((f) => f.properties.key)).toEqual(Array.from({ length: 23 }, (_, i) => i + 1.5));
    expect(got.every((f) => !("id" in f))).toBe(true);
    // Without any key, the table's own order.
    const unkeyed = layer("nokey", { primaryKey: null });
    const first = await page(q(unkeyed, { limit: 20 }));
    const rest = await page(q(unkeyed, { limit: 20, cursor: cursor(first.next) }));
    expect(new Set([...first.features, ...rest.features].map((f) => f.properties.name)).size).toBe(
      23,
    );
    await expect(data.features(q("nokey", { cursor: { o: 100_001 } }))).rejects.toMatchObject({
      code: "offset_too_large",
    });
    expect(await data.feature(layer("nokey"), null, "1", WGS84)).toBeUndefined();
  });

  it("ends a page before it grows too large, and goes on from there (D-223)", async () => {
    const small = createDataService(db, { maxPageBytes: 600 });
    const read = async (query: FeatureQuery) => {
      const p = await small.features(query);
      return { ...p, features: JSON.parse(p.featuresJson) as Feature[] };
    };
    for (const name of ["pts", "nokey"]) {
      const seen: Feature[][] = [];
      let next: string | undefined;
      do {
        const p = await read(q(name, { limit: 20, ...(next ? { cursor: cursor(next) } : {}) }));
        expect(p.numberReturned).toBe(p.features.length);
        expect(p.features.length).toBeGreaterThan(0);
        expect(p.features.length).toBeLessThan(20);
        seen.push(p.features);
        next = p.next;
      } while (next);
      const whole = await page(q(name, { limit: 100 }));
      expect(seen.flat(), name).toEqual(whole.features);
    }
    // Backwards it keeps the rows next to where it came from.
    const back = await read(q("pts", { limit: 20, cursor: { k: "21", d: "prev" } }));
    expect(back.features.length).toBeLessThan(20);
    expect(back.features.at(-1)?.id).toBe(20);
    expect(cursor(back.prev)).toMatchObject({ k: String(back.features[0]?.id), d: "prev" });
    // A single row over the limit is still an answer.
    const one = createDataService(db, { maxPageBytes: 1 });
    expect((await one.features(q("pts", { limit: 20 }))).numberReturned).toBe(1);
  });

  it("filters by a bbox in CRS84 and in EPSG:3857, on tables in 4326, 3857 and UTM", async () => {
    const box: [number, number, number, number] = [10.5, 45.5, 12.5, 46.5];
    // Grid points with lon 11 or 12 and lat 46: ids 8 and 9.
    const expected = ["p8", "p9"];
    expect(names(await all(q("pts", { bbox: { box, crs: WGS84 } })))).toEqual(expected);
    expect(names(await all(q("pts_3857", { bbox: { box, crs: WGS84 } })))).toEqual(expected);

    const merc = await testDb.query(
      "superuser",
      `select ST_XMin(b) x1, ST_YMin(b) y1, ST_XMax(b) x2, ST_YMax(b) y2
       from (select ST_Transform(ST_MakeEnvelope($1, $2, $3, $4, 4326), 3857) as b) s`,
      box,
    );
    const r = merc.rows[0] as Record<string, number>;
    const mbox: [number, number, number, number] = [r.x1 ?? 0, r.y1 ?? 0, r.x2 ?? 0, r.y2 ?? 0];
    expect(names(await all(q("pts", { bbox: { box: mbox, crs: MERCATOR } })))).toEqual(expected);
    expect(names(await all(q("pts_3857", { bbox: { box: mbox, crs: MERCATOR } })))).toEqual(
      expected,
    );

    // EPSG:4326 is latitude first.
    const latLon: [number, number, number, number] = [45.5, 10.5, 46.5, 12.5];
    expect(names(await all(q("pts", { bbox: { box: latLon, crs: EPSG4326 } })))).toEqual(expected);

    const java: [number, number, number, number] = [106.5, -6.7, 107, -6];
    expect(names(await all(q("pts_utm", { bbox: { box: java, crs: WGS84 } })))).toEqual([
      "Bogor",
      "Jakarta",
    ]);
  });

  it("splits a bbox that crosses the antimeridian", async () => {
    const crossing = await all(q("dateline", { bbox: { box: [179, -1, -179, 1], crs: WGS84 } }));
    expect(names(crossing)).toEqual(["east", "west"]);
  });

  it("writes CRS84, EPSG:4326 flipped, EPSG:3857 and the storage CRS, rounded", async () => {
    const berlin = async (crs: ParsedCrs, table = "pts") => {
      const f = await data.feature(layer(table), null, "25", crs);
      if (!f) throw new Error("no feature");
      return JSON.parse(f) as Feature;
    };
    expect((await berlin(WGS84)).geometry?.coordinates).toEqual([13.1234568, 52.9876543]);
    expect((await berlin(EPSG4326)).geometry?.coordinates).toEqual([52.9876543, 13.1234568]);
    const merc = (await berlin(MERCATOR)).geometry?.coordinates ?? [];
    expect(merc[0]).toBeCloseTo((13.123456789 * 20037508.342789244) / 180, 2);
    for (const v of merc) expect(Math.round(v * 1000) / 1000).toBe(v);
    // No "crs" member: Content-Crs says it.
    expect(Object.keys((await berlin(MERCATOR)).geometry ?? {}).sort()).toEqual([
      "coordinates",
      "type",
    ]);

    // A UTM table read in its own CRS, and in CRS84.
    const own = await all(q("pts_utm", { crs: { srid: 32748, latLon: false } }));
    const x = own[0]?.geometry?.coordinates[0] ?? 0;
    expect(x).toBeGreaterThan(100_000);
    expect(Math.round(x * 1000) / 1000).toBe(x);
    const lonLat = await all(q("pts_utm"));
    expect(lonLat[0]?.geometry?.coordinates[0]).toBeCloseTo(106.8, 6);
  });

  it("resolves axis order of other geographic systems from spatial_ref_sys", async () => {
    expect(await isGeographic(db, 4258)).toBe(true);
    expect(await isGeographic(db, 32748)).toBe(false);
    expect(parseCrs(epsgUri(4258))).toEqual({ srid: 4258, latLon: true });
    expect(parseCrs(CRS84)).toEqual(WGS84);
    // ETRS89 is latitude first, like EPSG:4326.
    const f = JSON.parse(
      (await data.feature(layer("pts"), null, "25", { srid: 4258, latLon: false })) ?? "{}",
    ) as Feature;
    expect(f.geometry?.coordinates[0]).toBeCloseTo(52.9876543, 5);
    await expect(validateExtraCrs(db, [2154, 4258])).resolves.toBeUndefined();
    await expect(validateExtraCrs(db, [2154, 999999])).rejects.toThrow(
      /KARTA_FEATURES_EXTRA_CRS: EPSG:999999 is not/,
    );
  });

  it("writes every property type with PostgreSQL's JSON conversion", async () => {
    const f = JSON.parse((await data.feature(layer("pts"), null, "25", WGS84)) ?? "{}") as Feature;
    expect(f.type).toBe("Feature");
    expect(f.id).toBe(25);
    expect(Object.keys(f.properties)).toEqual([
      "id",
      "name",
      "big",
      "price",
      "active",
      "opened",
      "seen",
      "tags",
      "labels",
      "code",
      "uid",
      "alt",
    ]);
    expect(f.properties).toEqual({
      id: 25,
      name: "Berlin",
      big: 9007199254740992, // a number: precision past 2^53 is lost in JavaScript (D-087)
      price: 12.5,
      active: true,
      opened: "2024-05-01",
      seen: "2024-05-01T12:00:00+00:00",
      tags: { kind: "capital", rank: 1 },
      labels: ["a", "b"],
      code: "berlin",
      uid: "11111111-2222-3333-4444-555555555555",
      alt: null,
    });
    const raw = (await data.feature(layer("pts"), null, "25", WGS84)) ?? "";
    expect(raw).toContain("9007199254740993");
  });

  it("writes a null geometry as null", async () => {
    const f = JSON.parse((await data.feature(layer("pts"), null, "26", WGS84)) ?? "{}") as Feature;
    expect(f.geometry).toBeNull();
    expect(f.properties.name).toBe("nowhere");
  });

  it("combines equality filters, datetime and a row rule", async () => {
    const l = layer("pts", { timeAttribute: "seen" });
    const active = equalityRule(l, "active", "true");
    const window = datetimeRule(l, "2024-01-05T00:00:00Z/2024-01-12T00:00:00Z");
    expect(window).not.toBeNull();
    const filters = [active, ...(window ? [window] : [])];
    // Ids 4 to 11 (seen on days 5 to 12), even ids only.
    expect(ids(await all(q(l, { filters })))).toEqual([4, 6, 8, 10]);
    const rowFilter = { attr: "id", op: "lt" as const, value: 10 };
    expect(ids(await all(q(l, { filters, rowFilter })))).toEqual([4, 6, 8]);
    expect(await data.count(q(l, { filters, rowFilter }))).toBe(3);

    // A date instant covers the whole day; a date attribute compares dates.
    expect(ids(await all(q(l, { filters: [datetimeRule(l, "2024-05-01") ?? active] })))).toEqual([
      25,
    ]);
    const byDate = layer("pts", { timeAttribute: "opened" });
    expect(
      ids(await all(q(byDate, { filters: [datetimeRule(byDate, "../2024-01-03") ?? active] }))),
    ).toEqual([1, 2]);
    expect(ids(await all(q(l, { filters: [equalityRule(l, "big", "9007199254740993")] })))).toEqual(
      [25],
    );
    expect(ids(await all(q(l, { filters: [equalityRule(l, "price", "12.5")] })))).toEqual([25]);

    // The row rule applies to single features too.
    expect(await data.feature(l, rowFilter, "12", WGS84)).toBeUndefined();
    expect(await data.feature(l, rowFilter, "8", WGS84)).toBeDefined();
  });

  it("looks up features by integer, text and uuid ids", async () => {
    expect(await data.feature(layer("pts"), null, "999", WGS84)).toBeUndefined();
    expect(await data.feature(layer("pts"), null, "abc", WGS84)).toBeUndefined();
    expect(await data.feature(layer("pts"), null, "1.5", WGS84)).toBeUndefined();
    const byCode = layer("pts", { featureIdColumn: "code" });
    const f = JSON.parse((await data.feature(byCode, null, "berlin", WGS84)) ?? "{}") as Feature;
    expect(f.id).toBe("berlin");
    const byUid = layer("pts", { featureIdColumn: "uid" });
    expect(
      await data.feature(byUid, null, "11111111-2222-3333-4444-555555555555", WGS84),
    ).toContain("Berlin");
    expect(await data.feature(byUid, null, "not-a-uuid", WGS84)).toBeUndefined();
  });

  it("serves the panel's rows with a geometry type and a WGS84 box", async () => {
    const { rows, next } = await data.items(q("pts_utm", { limit: 2 }));
    expect(next).toBeDefined();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      id: 1,
      properties: { id: 1, name: "Jakarta" },
      geometryType: "Point",
    });
    expect(rows[0]?.bbox?.[0]).toBeCloseTo(106.8, 6);
    expect(rows[0]?.bbox?.[1]).toBeCloseTo(-6.2, 6);
    const nowhere = await data.items(
      q("pts", { filters: [equalityRule(layer("pts"), "id", "26")] }),
    );
    expect(nowhere.rows).toEqual([
      expect.objectContaining({ id: 26, geometryType: null, bbox: null }),
    ]);
    const nokey = await data.items(q("nokey", { limit: 1 }));
    expect(nokey.rows[0]?.id).toBeNull();
  });

  it("lists feature id and time candidates", async () => {
    // alt is unique but nullable; id, code and uid are not null with a unique index of their own.
    expect(await data.featureIdCandidates(layer("pts"))).toEqual(["id", "code", "uid"]);
    expect(await data.featureIdCandidates(layer("nokey"))).toEqual([]);
    expect(await data.timeCandidates(layer("pts"))).toEqual(["opened", "seen"]);
  });

  it("estimates and counts", async () => {
    expect(await data.estimateCount(layer("pts"))).toBe(26);
    // Never analysed: unknown.
    expect(await data.estimateCount(layer("dateline"))).toBeNull();
    expect(await data.count(q("pts"))).toBe(26);
    expect(
      await data.count(q("pts", { bbox: { box: [10.5, 45.5, 12.5, 46.5], crs: WGS84 } })),
    ).toBe(2);
  });

  it("reads the temporal extent of the time attribute", async () => {
    expect(await data.temporalExtent(layer("pts"))).toBeNull();
    expect(await data.temporalExtent(layer("pts", { timeAttribute: "seen" }))).toEqual([
      "2024-01-02T00:00:00+00:00",
      "2024-05-01T12:00:00+00:00",
    ]);
    expect(await data.temporalExtent(layer("pts", { timeAttribute: "opened" }))).toEqual([
      "2024-01-02T00:00:00Z",
      "2024-05-01T00:00:00Z",
    ]);
  });

  it("uses the id index for keyset paging and the GiST index for the bbox", async () => {
    await testDb.query(
      "superuser",
      `create table city.big (id integer primary key, geom geometry(Point, 4326));
       insert into city.big select i, ST_SetSRID(ST_MakePoint(random() * 40, random() * 40), 4326)
       from generate_series(1, 20000) as i;
       create index big_geom_idx on city.big using gist (geom);
       analyze city.big;`,
    );
    const big = {
      ...layer("pts"),
      sourceTable: "big",
      attributes: [{ name: "id", type: "integer" }],
    };
    const dialect = new PgDialect();
    const plan = async (query: FeatureQuery) => {
      const { sql, params } = dialect.sqlToQuery(featuresSql(query));
      const { rows } = await testDb.query("superuser", `explain (format json) ${sql}`, params);
      return JSON.stringify(rows);
    };
    expect(await plan(q(big, { limit: 10, cursor: { k: 15000, d: "next" } }))).toContain(
      "big_pkey",
    );
    expect(
      await plan(q(big, { limit: 10, bbox: { box: [1, 1, 1.5, 1.5], crs: WGS84 } })),
    ).toContain("big_geom_idx");
  });

  it("keeps the CRS84 constant", () => {
    expect(CRS84).toBe("http://www.opengis.net/def/crs/OGC/1.3/CRS84");
  });
});
