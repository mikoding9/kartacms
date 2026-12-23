/**
 * Boxes and shapes in degrees against projected layers (D-162): however large
 * the literal, every row in the CRS's area of use is found, by the index.
 */
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CachedLayer } from "../catalog/cache.js";
import { createDb, type Db } from "../db/client.js";
import type { FilterNode } from "../filters/types.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { bboxSql } from "./geometry-sql.js";
import type { FeatureQuery } from "./query.js";
import { createDataService, type DataService } from "./service.js";

type Box = [number, number, number, number];
const CRS84 = { srid: 4326, latLon: false };
const LATLON = { srid: 4258, latLon: true };
const WORLD: Box = [-180, -90, 180, 90];

/** The systems, points in each one's area of use, and one point's own box. */
const SYSTEMS: Record<number, [number, number][]> = {
  26918: [
    [-77.9, 28.4],
    [-75, 40],
    [-72.1, 83.9],
    [-79, 38],
  ],
  2154: [
    [-9.8, 41.2],
    [2.35, 48.85],
    [10.3, 51.5],
  ],
  3031: [
    [0, -89.9],
    [0, -61],
    [90, -75],
    [-179.9, -70],
    [180, -80],
    [-45, -65],
  ],
  3413: [
    [10, 89.9],
    [-45, 61],
    [135, 75],
    [180, 70],
  ],
  2193: [
    [166.4, -47.3],
    [174.8, -36.8],
    [178.6, -37.7],
    [-176.5, -44],
  ],
  3035: [
    [-35.5, 24.7],
    [10, 52],
    [44.8, 84.7],
  ],
  3832: [
    [98.7, 0],
    [150, -59],
    [179.9, 10],
    [-179.9, 10],
    [-68.1, 66],
  ],
  3395: [
    [-179.9, -79],
    [0, 0],
    [179.9, 83.9],
  ],
  32748: [
    [102.1, -79],
    [106.8, -6.2],
    [107.9, -0.1],
    // The rest of Indonesia, kept in this one zone.
    [95.3, 5.5],
    [128.2, -3.7],
    [140.7, -2.5],
  ],
  4258: [
    [-16, 33.3],
    [10, 52],
    [37.9, 84.7],
    [150, -30],
  ],
};
const systems = Object.keys(SYSTEMS).map(Number);

describe.skipIf(!adminUrl)("literals in degrees on projected layers (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let data: DataService;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    for (const srid of systems) {
      const values = (SYSTEMS[srid] ?? [])
        .map(
          ([x, y], i) =>
            `(${i + 1}, ST_Transform('SRID=4326;POINT(${x} ${y})'::geometry, ${srid}))`,
        )
        .join(", ");
      await testDb.query(
        "superuser",
        `create table public.s${srid} (id integer primary key, geom geometry(Point, ${srid}));
         insert into public.s${srid} values ${values};
         create index on public.s${srid} using gist (geom);
         grant select on public.s${srid} to karta_app`,
      );
    }
    await testDb.query(
      "superuser",
      `create table public.big (id integer primary key, geom geometry(Point, 26918));
       insert into public.big select i, ST_Transform(ST_SetSRID(ST_MakePoint(-78 + (i % 200) * 0.03,
         30 + (i / 200) * 0.3), 4326), 26918) from generate_series(1, 20000) i;
       create index big_geom on public.big using gist (geom);
       analyze public.big; grant select on public.big to karta_app`,
    );
    db = createDb(testDb.urlFor("karta_app"), "10s");
    data = createDataService(db);
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  const query = (srid: number, over: Partial<FeatureQuery>, table = `s${srid}`): FeatureQuery => ({
    layer: {
      id: table,
      slug: table,
      sourceSchema: "public",
      sourceTable: table,
      geometryColumn: "geom",
      srid,
      primaryKey: "id",
      featureIdColumn: null,
      attributes: [{ name: "id", type: "integer" }],
      fields: [],
    } as unknown as CachedLayer,
    rowFilter: null,
    filters: [],
    limit: 100,
    crs: CRS84,
    ...over,
  });
  const ids = async (q: FeatureQuery) => (await data.items(q)).rows.map((r) => r.id);
  const inBox = (srid: number, box: Box) => ids(query(srid, { bbox: { box, crs: CRS84 } }));
  const expected = (srid: number, test: (x: number, y: number) => boolean) =>
    (SYSTEMS[srid] ?? []).flatMap(([x, y], i) => (test(x, y) ? [i + 1] : []));
  const polygon = ([w, s, e, n]: Box): FilterNode => ({
    op: "meets",
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [w, s],
          [e, s],
          [e, n],
          [w, n],
          [w, s],
        ],
      ],
    },
    crs: CRS84,
  });

  it.each(systems)("EPSG:%i: a world box, and nearly one, match every row", async (srid) => {
    const all = expected(srid, () => true);
    expect(await inBox(srid, WORLD)).toEqual(all);
    expect(await ids(query(srid, { filters: [polygon(WORLD)] }))).toEqual(all);
    expect(await data.count(query(srid, { bbox: { box: WORLD, crs: CRS84 } }))).toBe(all.length);
    expect(await inBox(srid, [-170, -80, 170, 80])).toEqual(
      expected(srid, (x, y) => Math.abs(x) <= 170 && Math.abs(y) <= 80),
    );
    // Nothing outside the world: its complement is empty.
    expect(await ids(query(srid, { filters: [{ not: polygon(WORLD) }] }))).toEqual([]);
  });

  it.each(systems)("EPSG:%i: hemispheres and small boxes match their rows", async (srid) => {
    const hemispheres: [Box, (x: number, y: number) => boolean][] = [
      [[-180, 0, 180, 90], (_x, y) => y >= 0],
      [[-180, -90, 180, 0], (_x, y) => y <= 0],
      [[0, -90, 180, 90], (x) => x >= 0],
      [[-180, -90, -0.5, 90], (x) => x <= -0.5],
    ];
    for (const [box, test] of hemispheres) {
      // A point on the antimeridian is on these boxes' edge, where rounding decides.
      const edge = expected(srid, (x) => Math.abs(x) === 180);
      const found = (await inBox(srid, box)).filter((id) => !edge.includes(Number(id)));
      expect(found, String(box)).toEqual(
        expected(srid, (x, y) => test(x, y) && Math.abs(x) !== 180),
      );
    }
    for (const [i, [x, y]] of (SYSTEMS[srid] ?? []).entries()) {
      const box: Box = [Math.max(x - 0.05, -180), y - 0.05, Math.min(x + 0.05, 180), y + 0.05];
      expect(await inBox(srid, box), String(box)).toEqual([i + 1]);
    }
  });

  it("matches nothing, and is not unknown, far from the area of use", async () => {
    const australia = polygon([110, -45, 155, -10]);
    expect(await ids(query(26918, { filters: [australia] }))).toEqual([]);
    expect(await ids(query(26918, { filters: [{ not: australia }] }))).toEqual([1, 2, 3, 4]);
  });

  it("cuts each member of a collection", async () => {
    const geometries = [polygon([-76, 39, -74, 41]), polygon([110, -45, 155, -10])].flatMap((n) =>
      "op" in n && n.op === "meets" ? [n.geometry] : [],
    );
    const node: FilterNode = {
      op: "meets",
      geometry: { type: "GeometryCollection", geometries },
      crs: CRS84,
    };
    expect(await ids(query(26918, { filters: [node] }))).toEqual([2]);
    expect(await ids(query(26918, { filters: [{ not: node }] }))).toEqual([1, 3, 4]);
  });

  it("takes boxes across the antimeridian, also in another geographic system", async () => {
    expect(await inBox(2193, [170, -50, -170, -30])).toEqual([2, 3, 4]);
    const box = { box: [-50, 170, -30, -170] as Box, crs: LATLON };
    expect(await ids(query(2193, { bbox: box }))).toEqual([2, 3, 4]);
    expect(await ids(query(2193, { filters: [{ op: "meets_box", ...box }] }))).toEqual([2, 3, 4]);
  });

  it("takes a literal in Web Mercator the same way", async () => {
    const m = 20037508.342789244;
    const crs = { srid: 3857, latLon: false };
    expect(await ids(query(26918, { bbox: { box: [-m, -m, m, m], crs } }))).toEqual([1, 2, 3, 4]);
  });

  it("keeps a long slanted Web Mercator edge straight in Web Mercator", async () => {
    const m = 20037508.342789244;
    const at = (lon: number, lat: number) => [
      (lon * m) / 180,
      (Math.log(Math.tan(((90 + lat) * Math.PI) / 360)) * m) / Math.PI,
    ];
    // Above the diagonal from (-80, 30) to (-70, 49.4): at -75 it runs at 40.4, not 39.7.
    const ring = [at(-80, 30), at(-70, 49.4), at(-80, 49.4), at(-80, 30)];
    const node: FilterNode = {
      op: "meets",
      geometry: { type: "Polygon", coordinates: [ring] },
      crs: { srid: 3857, latLon: false },
    };
    expect(await ids(query(26918, { filters: [node] }))).toEqual([4]);
  });

  it("uses the GiST index, and answers a world box fast", async () => {
    const column = { geom: sql`t.geom`, srid: 26918 };
    const local = bboxSql(column, { box: [-75.1, 39.9, -75, 40.1], crs: CRS84 });
    const plan = await db.execute<{ "QUERY PLAN": string }>(
      sql`explain select 1 from public.big t where ${local}`,
    );
    expect(plan.rows.map((r) => r["QUERY PLAN"]).join("\n")).toContain("big_geom");
    const started = performance.now();
    expect(await data.count(query(26918, { bbox: { box: WORLD, crs: CRS84 } }, "big"))).toBe(20000);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("answers a parameter error for a geometry PostGIS cannot transform, on every call", async () => {
    const crs = { srid: 32748, latLon: false };
    const bbox: FeatureQuery["bbox"] = { box: [1e300, 1e300, 1e301, 1e301], crs };
    const filters: FilterNode[] = [
      { op: "meets", geometry: { type: "Point", coordinates: [1e300, 1e300] }, crs },
    ];
    for (const over of [{ bbox }, { filters }]) {
      const q = query(2154, over);
      for (const run of [() => data.features(q), () => data.items(q), () => data.count(q)]) {
        await expect(run()).rejects.toMatchObject({ code: "invalid_parameter" });
      }
    }
  });
});
