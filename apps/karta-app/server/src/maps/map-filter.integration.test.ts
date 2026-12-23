/**
 * The display filter's MapLibre expression against the row rule's SQL (D-175),
 * on the same rows: the values are read back from live tiles, and the
 * expression runs in MapLibre's own evaluator.
 */

import { mapFilterExpression } from "@karta/job-types/map-filter";
import { attributeKind, operatorsFor, type RowRule } from "@karta/job-types/row-rule";
import { VectorTile } from "@mapbox/vector-tile";
import { type FilterSpecification, featureFilter } from "@maplibre/maplibre-gl-style-spec";
import { sql } from "drizzle-orm";
import { PbfReader } from "pbf";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { CachedLayer } from "../catalog/cache.js";
import { createDb, type Db } from "../db/client.js";
import { compileRowRule } from "../permissions/compile.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createLiveTileEngine } from "../tiles/live.js";
import { checkFilter } from "./arrange.js";

/** Per column: its type, the values in the table, and constants to compare with. */
const COLUMNS: Record<string, { type: string; values: string[]; constants: unknown[] }> = {
  small: { type: "smallint", values: ["-3", "0", "7"], constants: [-3, 0, 6.5, 7, 1e300] },
  big: {
    type: "bigint",
    values: [
      "-4503599627370496",
      "-4503599627370495",
      "0",
      "4503599627370496",
      "4503599627370497",
      "9007199254740991",
      "9007199254740992",
      "9007199254740993",
      "9223372036854775807",
    ],
    constants: [0, 0.5, 4503599627370495, -4503599627370495],
  },
  // Below -2^52 a client reads a value without its sign: only equality holds.
  hash: {
    type: "bigint",
    values: ["-4503599627370497", "-9007199254740993", "-9223372036854775808", "5"],
    constants: [5, 4503599627370495, -4503599627370495],
  },
  ratio: {
    type: "double precision",
    values: ["0.1", "-0", "0.30000000000000004", "NaN", "Infinity", "-Infinity", "1e-320"],
    constants: [0.1, 0, 0.3, 0.30000000000000004, 1e308, -5],
  },
  single: {
    type: "real",
    values: ["0.1", "0", "-0.1", "16777216", "NaN", "Infinity", "3.4028235e38", "1e-45", "2.5"],
    constants: [0.1, 0, -0.1, 0.10000000149011612, 16777217, 1e300, 1e-300, 3.4028235e38, 2.5],
  },
  price: {
    type: "numeric(10,2)",
    values: ["12.50", "0.00", "-0.10", "99999999.99", "NaN", "100"],
    constants: [12.5, 0, -0.1, 99999999.99, 100, 12.505],
  },
  wide: {
    type: "numeric",
    values: [
      "0.1",
      "0.10",
      "0.10000000000000000001",
      "0.09999999999999999999999",
      "-0.10000000000000000001",
      "-0.0999999999999999999999",
      "-0.100",
      "1000",
      "1000.000",
      "999.99999999999999999999",
      "1000.00000000000000000001",
      "-1000.0",
      "-999.99999999999999999999",
      "-1000.00000000000000000001",
      "120",
      "12",
      "1e30",
      "1e400",
      "-1e400",
      "0",
      "0.000",
      "NaN",
      "Infinity",
      "-Infinity",
      "9007199254740993",
      "0.0000001",
    ],
    constants: [0.1, -0.1, 1000, -1000, 12, 1, 0, 1e30, 1e-7, 9007199254740992, 1.7e308, 10],
  },
  name: {
    type: "text",
    values: [
      "",
      "Berlin",
      "berlin",
      "São Paulo",
      "SÃO",
      "100% _x",
      "a\\b",
      "日本",
      "😀 ok",
      " x ",
      "NaN",
    ],
    constants: [
      "",
      "Berlin",
      "berlin",
      "São Paulo",
      "SÃO",
      "日本",
      "😀 ok",
      "%",
      "lin",
      "são",
      " ",
      "B",
    ],
  },
  code: {
    type: "character(4)",
    values: ["ab", "", "abcd", " b", "é"],
    constants: ["ab", "ab ", "", "abcd", "abcde", "é", "b", "B"],
  },
  handle: { type: "citext", values: ["Ada", "ada"], constants: ["Ada", "ada", "AD"] },
  short: { type: "character varying(5)", values: ["ab", "ab "], constants: ["ab", "ab "] },
  active: { type: "boolean", values: ["true", "false"], constants: [true, false] },
  uid: {
    type: "uuid",
    values: ["aaaaaaaa-1111-4111-8111-111111111111", "bbbbbbbb-1111-4111-8111-111111111111"],
    constants: ["AAAAAAAA-1111-4111-8111-111111111111", "cccccccc-1111-4111-8111-111111111111"],
  },
  opened: {
    type: "date",
    values: ["2024-05-01", "0099-01-01", "4000-01-01 BC", "12024-01-01", "infinity", "-infinity"],
    constants: ["2024-05-01", "0100-01-01", "9999-12-31"],
  },
  at: {
    type: "timestamp without time zone",
    values: [
      "2024-05-01 00:00",
      "2024-05-01 10:00:00.5",
      "2024-05-01 10:00:00.51",
      "2024-05-01 10:00",
      "0044-03-15 10:00 BC",
      "12024-01-01",
      "infinity",
      "-infinity",
    ],
    constants: [
      "2024-05-01",
      "2024-05-01T10:00:00.500",
      "2024-05-01 10:00",
      "2024-05-01T10:00:00+05:00",
      "2024-04-30T24:00:00",
    ],
  },
  seen: {
    type: "timestamp with time zone",
    values: [
      "2024-05-01 10:00:00+00",
      "2024-05-01 10:00:00.123456+02",
      "0044-03-15 10:00+00 BC",
      "12024-01-01 00:00+00",
      "infinity",
      "-infinity",
    ],
    constants: [
      "2024-05-01T10:00:00Z",
      "2024-05-01T12:00:00+02:00",
      "2024-05-01T08:00:00.123456Z",
      "2024-05-01T15:30:00+0530",
      "2024-05-01",
    ],
  },
  tags: { type: "jsonb", values: ['{"a": 1}', "null"], constants: [] },
  labels: { type: "text[]", values: ["{a,b}", "{}"], constants: [] },
};

/** A small generator with a seed, so a failure can be run again. */
function random(seed: number) {
  let s = seed;
  const next = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T;
  return { next, pick };
}

describe.skipIf(!adminUrl)("a display filter answers as the row rule's SQL (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let layer: CachedLayer;
  let features: { row: number; id: number | undefined; properties: Record<string, unknown> }[];

  beforeAll(async () => {
    testDb = await createTestDatabase();
    const names = Object.keys(COLUMNS);
    await testDb.query(
      "superuser",
      `create extension citext;
       create table public.things (fid bigint primary key, row integer,
         ${names.map((n) => `"${n}" ${COLUMNS[n]?.type}`).join(", ")},
         geom geometry(Point, 4326) default ST_SetSRID(ST_MakePoint(13, 52), 4326));
       grant select on public.things to karta_app;`,
    );
    // A row per value, the other columns taking turns; then one with nothing.
    const longest = Math.max(...names.map((n) => COLUMNS[n]?.values.length ?? 0));
    const { next, pick } = random(7);
    const ids = ["-5", "0", "1", "9007199254740991", "9007199254740993"];
    for (let i = 0; i <= longest * 3; i++) {
      const row = names.map((n) => {
        const values = COLUMNS[n]?.values ?? [];
        if (i === longest * 3) return null;
        if (i < longest) return values[i % values.length] ?? null;
        return next() < 0.3 ? null : pick(values);
      });
      await testDb.query(
        "superuser",
        `insert into public.things (fid, row, ${names.map((n) => `"${n}"`).join(", ")})
         values ($1, $2, ${names.map((_, j) => `$${j + 3}`).join(", ")})`,
        [ids[i] ?? String(100 + i), i, ...row],
      );
    }
    db = createDb(testDb.urlFor("karta_app"), "20s");
    const attributes = [
      { name: "fid", type: "bigint" },
      { name: "row", type: "integer" },
      ...names.map((name) => ({ name, type: COLUMNS[name]?.type ?? "" })),
    ];
    layer = {
      id: "00000000-0000-4000-8000-000000000001",
      slug: "things",
      kind: "vector",
      sourceType: "postgis_table",
      sourceSchema: "public",
      sourceTable: "things",
      geometryColumn: "geom",
      srid: 4326,
      primaryKey: "fid",
      attributes,
    } as unknown as CachedLayer;
    const tile = await createLiveTileEngine(db).render(layer, 0, 0, 0);
    const mvt = new VectorTile(new PbfReader(tile)).layers.things;
    features = Array.from({ length: mvt?.length ?? 0 }, (_, i) => {
      const f = mvt?.feature(i);
      return { row: Number(f?.properties.row), id: f?.id, properties: { ...f?.properties } };
    });
    expect(features).toHaveLength(longest * 3 + 1);
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  async function rowsBySql(rule: RowRule): Promise<number[]> {
    const { rows } = await db.execute<{ row: number }>(
      sql`select t.row from public.things t where ${compileRowRule(rule, layer)} order by t.row`,
    );
    return rows.map((r) => r.row);
  }

  /** As MapLibre's worker does; a runtime error, which it only warns about, fails the test. */
  function rowsByMap(rule: RowRule): number[] {
    const result = mapFilterExpression(rule, layer);
    if (!result.ok) throw new Error(`${result.error}: ${result.reason} ${JSON.stringify(rule)}`);
    // Through JSON, as a style travels.
    const expression = JSON.parse(JSON.stringify(result.expression)) as FilterSpecification;
    const { filter } = featureFilter(expression, "filter");
    const warn = vi.spyOn(console, "warn").mockImplementation((m) => {
      throw new Error(`${m} ${JSON.stringify(rule)}`);
    });
    try {
      return features
        .filter(({ id, properties }) =>
          filter({ zoom: 3 }, { type: 1, id, properties } as unknown as Parameters<
            typeof filter
          >[1]),
        )
        .map((f) => f.row)
        .sort((a, b) => a - b);
    } finally {
      warn.mockRestore();
    }
  }

  const same = async (rule: RowRule) =>
    expect(rowsByMap(rule), JSON.stringify(rule)).toEqual(await rowsBySql(rule));

  /** Every condition of a column with one constant, or with several for a list. */
  function leaves(attr: string, type: string, constants: readonly unknown[]): RowRule[] {
    return operatorsFor(attributeKind(type)).flatMap((op): RowRule[] => {
      if (attr === "hash" && ["lt", "le", "gt", "ge"].includes(op)) return [];
      if (op === "is_null" || op === "not_null") return [{ attr, op }];
      if (op === "in" || op === "not_in") {
        const lists = [constants, constants.slice(0, 1), constants.slice(1, 3)];
        return lists.map((values) => ({ attr, op, values }) as unknown as RowRule);
      }
      return constants
        .filter((value) => op !== "contains" || value !== "")
        .map((value) => ({ attr, op, value }) as RowRule);
    });
  }

  /** The refusals the conditions below may meet; anything else fails. */
  const supported = (rule: RowRule) => {
    const result = mapFilterExpression(rule, layer);
    if (!result.ok) expect(result.reason).toMatch(/padded with spaces/);
    return result.ok;
  };

  it.each(Object.entries(COLUMNS))(
    "agrees on every operator of %s, and on its negation",
    async (attr, { type, constants }) => {
      for (const rule of leaves(attr, type, constants)) {
        if (!supported(rule)) continue;
        await same(rule);
        await same({ not: rule });
      }
    },
  );

  it("agrees on the feature id, which a tile leaves out when it is negative", async () => {
    expect(features.filter((f) => f.id === undefined)).toHaveLength(1);
    for (const rule of leaves("fid", "bigint", [0, 1, 1.5, 4503599627370495])) {
      if ("attr" in rule && (rule.op === "is_null" || rule.op === "not_null")) continue;
      await same(rule);
      await same({ not: rule });
    }
  });

  it("agrees on random rules, nested with all, any and not", async () => {
    const seed = 20261224;
    const { next, pick } = random(seed);
    const pool = Object.entries(COLUMNS)
      .flatMap(([attr, { type, constants }]) => leaves(attr, type, constants))
      .filter(supported);
    const make = (depth: number): RowRule => {
      const r = next();
      if (depth === 0 || r < 0.25) return pick(pool);
      if (r < 0.45) return { not: make(depth - 1) };
      const parts = Array.from({ length: 1 + Math.floor(next() * 3) }, () => make(depth - 1));
      return (r < 0.72 ? { all: parts } : { any: parts }) as RowRule;
    };
    for (let i = 0; i < 400; i++) await same(make(4));
  });

  it("agrees on random numbers close to each other", async () => {
    const { next, pick } = random(11);
    for (let i = 0; i < 150; i++) {
      const digits = 1 + Math.floor(next() * 17);
      const value = Number((next() * 2 - 1).toPrecision(digits)) * 10 ** Math.floor(next() * 12);
      const attr = pick(["wide", "single", "ratio", "price", "small"]);
      const op = pick(["eq", "ne", "lt", "le", "gt", "ge"] as const);
      await same({ attr, op, value });
    }
    // The column's own values, and their neighbours among doubles.
    for (const text of COLUMNS.wide?.values ?? []) {
      const n = Number(text);
      if (!Number.isFinite(n)) continue;
      for (const value of [n, n * (1 + Number.EPSILON), n * (1 - Number.EPSILON)]) {
        for (const op of ["eq", "lt", "le", "gt", "ge"] as const)
          await same({ attr: "wide", op, value });
      }
    }
  });

  it("checks a filter's accented letters against the database's own lower()", async () => {
    const accented: RowRule = { any: [{ attr: "name", op: "contains", value: "SÃO" }] };
    await expect(checkFilter(db, accented, layer)).resolves.toBeUndefined();
    const c = await testDb.query("superuser", `select lower('Ã' collate "C") = 'ã' as folds`);
    expect(c.rows[0].folds).toBe(false);
    // A database with the C locale answers so for everything.
    const cLocale = {
      execute: async () => ({ rows: [{ i: 0 }] }),
    } as unknown as Parameters<typeof checkFilter>[0];
    await expect(checkFilter(cLocale, accented, layer)).rejects.toMatchObject({
      code: "filter_not_supported",
      details: { layerId: layer.id, path: "any[0].value" },
    });
  });
});
