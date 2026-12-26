import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import type { CachedLayer } from "../catalog/cache.js";
import {
  countSql,
  type FeatureQuery,
  featureIdOf,
  featureSql,
  featuresSql,
  itemsSql,
  MAX_OFFSET,
  propertiesSql,
} from "./query.js";

const dialect = new PgDialect();

function layer(over: Partial<CachedLayer> = {}): CachedLayer {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    slug: "parcels",
    kind: "vector",
    sourceType: "postgis_table",
    sourceSchema: "public",
    sourceTable: "parcels",
    geometryColumn: "geom",
    geometryType: "MultiPolygon",
    srid: 4326,
    primaryKey: "id",
    uploadId: null,
    attributes: [
      { name: "id", type: "integer" },
      { name: "name", type: "text" },
    ],
    mode: "live",
    cacheMaxAgeSeconds: null,
    visibility: "public",
    listed: true,
    title: "Parcels",
    description: null,
    attribution: null,
    licence: null,
    extent: null,
    minZoom: 0,
    maxZoom: 22,
    currentBuildId: null,
    featureIdColumn: null,
    timeAttribute: null,
    searchAttributes: [],
    editing: null,
    attachmentsEnabled: false,
    attachmentsPrivate: false,
    fields: [],
    popupTitle: null,
    raster: null,
    defaultStyleId: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    ...over,
  };
}

const CRS84 = { srid: 4326, latLon: false };

function query(over: Partial<FeatureQuery> = {}): FeatureQuery {
  return { layer: layer(), rowFilter: null, filters: [], limit: 10, crs: CRS84, ...over };
}

const toSql = (q: ReturnType<typeof featuresSql>) => dialect.sqlToQuery(q);
const flat = (s: string) => s.replace(/\s+/g, " ");

describe("featureIdOf (D-089)", () => {
  it("is the chosen column, else the primary key, if integer, text or uuid", () => {
    expect(featureIdOf(layer())).toBe("id");
    expect(featureIdOf(layer({ featureIdColumn: "name" }))).toBe("name");
    expect(
      featureIdOf(layer({ primaryKey: "uid", attributes: [{ name: "uid", type: "uuid" }] })),
    ).toBe("uid");
    for (const type of ["numeric", "double precision", "date", "jsonb", "text[]"]) {
      expect(featureIdOf(layer({ attributes: [{ name: "id", type }] })), type).toBeUndefined();
    }
    expect(featureIdOf(layer({ primaryKey: null }))).toBeUndefined();
    expect(featureIdOf(layer({ primaryKey: "gone" }))).toBeUndefined();
    expect(featureIdOf(layer({ featureIdColumn: "gone" }))).toBeUndefined();
  });
});

describe("featuresSql", () => {
  it("pages by keyset, binding the key with the id's cast", () => {
    const first = flat(toSql(featuresSql(query())).sql);
    expect(first).toContain('order by t."id" asc limit $');
    expect(first).not.toMatch(/t\."id" [<>]/);

    const next = toSql(featuresSql(query({ cursor: { k: "42", d: "next" } })));
    expect(flat(next.sql)).toMatch(/t\."id" > \$\d+::bigint/);
    expect(next.params).toContain("42");
    expect(next.params).toContain(11); // limit + 1

    const prev = flat(toSql(featuresSql(query({ cursor: { k: 42, d: "prev" } }))).sql);
    expect(prev).toMatch(/t\."id" < \$\d+::bigint/);
    expect(prev).toContain('order by t."id" desc');
    // Put back in ascending order.
    expect(prev).toContain("json_agg(f order by k)");
  });

  it("refuses a cursor that does not fit the layer", () => {
    expect(() => featuresSql(query({ cursor: { k: "abc", d: "next" } }))).toThrow(/cursor/);
    expect(() => featuresSql(query({ cursor: { o: 10 } }))).toThrow(/cursor/);
    const noId = layer({ primaryKey: null });
    expect(() => featuresSql(query({ layer: noId, cursor: { k: 1, d: "next" } }))).toThrow(
      /cursor/,
    );
  });

  it("pages by offset without a feature id, capped", () => {
    const noId = layer({ primaryKey: "price", attributes: [{ name: "price", type: "numeric" }] });
    const q = toSql(featuresSql(query({ layer: noId, cursor: { o: 30 } })));
    expect(flat(q.sql)).toMatch(/order by t\."price" offset \$\d+::integer limit/);
    expect(q.params).toContain(30);
    expect(flat(q.sql)).not.toContain("ctid");
    expect(() => featuresSql(query({ layer: noId, cursor: { o: MAX_OFFSET + 1 } }))).toThrow(
      expect.objectContaining({ code: "offset_too_large" }),
    );
  });

  it("filters a bbox in the table's SRID; two boxes across the antimeridian", () => {
    const one = toSql(featuresSql(query({ bbox: { box: [10, 50, 11, 51], crs: CRS84 } })));
    expect(flat(one.sql)).toMatch(/t\."geom" && \(select ST_MakeEnvelope\(/);
    expect(flat(one.sql)).toContain('ST_Intersects(t."geom"');
    expect(one.params).toEqual(expect.arrayContaining([10, 50, 11, 51]));

    const across = toSql(featuresSql(query({ bbox: { box: [170, -10, -170, 10], crs: CRS84 } })));
    expect(flat(across.sql)).toMatch(/\) or \(t\."geom" &&/);
    expect(across.params).toEqual(expect.arrayContaining([170, 180, -180, -170]));

    expect(() =>
      featuresSql(query({ bbox: { box: [10, 0, 5, 1], crs: { srid: 3857, latLon: false } } })),
    ).toThrow(/west/);
  });

  it("swaps a latitude-first bbox", () => {
    const q = toSql(
      featuresSql(query({ bbox: { box: [50, 10, 51, 11], crs: { srid: 4326, latLon: true } } })),
    );
    const i = q.params.indexOf(10);
    expect(q.params.slice(i, i + 4)).toEqual([10, 50, 11, 51]);
  });

  it("densifies a bbox for a table in another projection, not between 4326 and 3857", () => {
    const utm = layer({ srid: 32748 });
    const dense = flat(
      toSql(featuresSql(query({ layer: utm, bbox: { box: [106, -7, 107, -6], crs: CRS84 } }))).sql,
    );
    expect(dense).toContain("ST_Segmentize(piece, side)");
    expect(dense).toContain("postgis_srs(");
    const merc = layer({ srid: 3857 });
    const direct = flat(
      toSql(featuresSql(query({ layer: merc, bbox: { box: [106, -7, 107, -6], crs: CRS84 } }))).sql,
    );
    expect(direct).toContain("ST_Transform(ST_MakeEnvelope(");
    expect(direct).not.toContain("ST_Segmentize");
  });

  it("transforms and flips the output geometry only as needed", () => {
    const crs84 = flat(toSql(featuresSql(query())).sql);
    expect(crs84).toContain('ST_AsGeoJSON(t."geom", $');
    const q4326 = toSql(featuresSql(query({ crs: { srid: 4326, latLon: true } })));
    expect(flat(q4326.sql)).toContain('ST_FlipCoordinates(t."geom")');
    expect(q4326.params).toContain(7);
    const q3857 = toSql(featuresSql(query({ crs: { srid: 3857, latLon: false } })));
    expect(flat(q3857.sql)).toContain('ST_Transform(t."geom", $');
    expect(q3857.params).toContain(3);
  });

  it("ANDs the row rule and each filter as conditions of their own (D-162)", () => {
    const q = toSql(
      featuresSql(
        query({
          rowFilter: { attr: "name", op: "ne", value: "secret" },
          filters: [{ attr: "id", op: "eq", value: "3" }],
        }),
      ),
    );
    expect(flat(q.sql)).toMatch(
      /where \(t\."name" <> \$\d+::text\) and \(t\."id" = \$\d+::bigint\)/,
    );
    expect(q.params).toEqual(expect.arrayContaining(["secret", "3"]));
  });

  it("quotes hostile names and binds them as keys", () => {
    const hostile = 'x"); drop table t; --';
    const l = layer({
      sourceSchema: 'evil"schema',
      sourceTable: "t'able",
      geometryColumn: 'g"eom',
      primaryKey: hostile,
      attributes: [{ name: hostile, type: "integer" }],
    });
    for (const statement of [
      featuresSql(query({ layer: l, cursor: { k: 1, d: "next" } })),
      itemsSql(query({ layer: l })),
      countSql(
        query({
          layer: l,
          filters: [{ attr: hostile, op: "eq", value: "1" }],
          bbox: { box: [0, 0, 1, 1], crs: CRS84 },
        }),
      ),
      featureSql(l, null, "1", CRS84),
    ]) {
      if (!statement) throw new Error("no statement");
      const q = toSql(statement);
      expect(q.sql).toContain('"evil""schema"."t\'able"');
      expect(q.sql).toContain('t."x""); drop table t; --"');
      expect(q.sql).toContain('t."g""eom"');
      expect(q.sql).not.toContain("drop table t; --'");
    }
    expect(toSql(itemsSql(query({ layer: l }))).params).toContain(hostile);
  });
});

describe("a sorted page (D-164)", () => {
  it("binds the cursor with the columns' own casts, and quotes hostile names", () => {
    const hostile = 'x"); drop table t; --';
    const l = layer({
      attributes: [
        { name: "id", type: "integer" },
        { name: hostile, type: "real" },
      ],
    });
    const q = toSql(
      itemsSql(
        query({
          layer: l,
          sort: { attr: hostile, desc: true },
          cursor: { s: `-${hostile}`, v: "0.1", k: "7" },
        }),
      ),
    );
    expect(flat(q.sql)).toMatch(
      /\(t\."x""\); drop table t; --", t\."id"\) < \(\$\d+::real, \$\d+::integer\)/,
    );
    expect(q.params).toEqual(expect.arrayContaining(["0.1", "7", 11]));
  });

  it("refuses a column without an order, the geometry, and a layer without a feature id", () => {
    const l = layer({
      attributes: [
        { name: "id", type: "integer" },
        { name: "tags", type: "jsonb" },
      ],
    });
    for (const [on, attr] of [
      [l, "tags"],
      [l, "geom"],
      [layer({ primaryKey: null }), "name"],
    ] as const) {
      expect(() => itemsSql(query({ layer: on, sort: { attr, desc: false } })), attr).toThrow(
        expect.objectContaining({ code: "sort_not_available" }),
      );
    }
  });
});

describe("propertiesSql", () => {
  it("uses one json_build_object up to 50 attributes, and joins objects of 50 beyond", () => {
    const few = layer({
      attributes: [
        { name: "a", type: "text" },
        { name: "geom", type: "geometry" },
      ],
    });
    const small = toSql(propertiesSql(few));
    expect(small.sql).toBe('json_build_object($1::text, t."a")');
    const many = layer({
      attributes: Array.from({ length: 120 }, (_, i) => ({ name: `c${i}`, type: "integer" })),
    });
    const big = toSql(propertiesSql(many));
    expect(big.sql.match(/json_build_object\(/g)).toHaveLength(3);
    expect(big.sql).toContain("concat_ws");
  });
});

describe("featureSql", () => {
  it("is undefined without a feature id or for an id of the wrong type", () => {
    expect(featureSql(layer({ primaryKey: null }), null, "1", CRS84)).toBeUndefined();
    expect(featureSql(layer(), null, "abc", CRS84)).toBeUndefined();
    expect(featureSql(layer(), null, "99999999999999999999", CRS84)).toBeUndefined();
    const uuid = layer({ primaryKey: "uid", attributes: [{ name: "uid", type: "uuid" }] });
    expect(featureSql(uuid, null, "nope", CRS84)).toBeUndefined();
    expect(featureSql(uuid, null, "11111111-2222-3333-4444-555555555555", CRS84)).toBeDefined();
  });
});
