/**
 * Sorted pages against PostgreSQL (D-164): for every type the pages together
 * equal one `order by`, the index is used from the first page to the last, and
 * only indexes that serve the order count.
 */
import type { RowRule } from "@karta/job-types/row-rule";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CachedLayer } from "../catalog/cache.js";
import { createDb, type Db } from "../db/client.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { type Cursor, decodeCursor, encodeCursor } from "./cursor.js";
import { type FeatureQuery, itemsSql } from "./query.js";
import { createDataService, type DataService } from "./service.js";
import type { Sort } from "./sort.js";

/** Values of each type, as SQL literals; each is used twice, for ties. */
const VALUES: Record<string, string[]> = {
  smallint: ["-32768", "0", "7", "32767"],
  integer: ["-5", "0", "42", "2147483647"],
  bigint: ["-9223372036854775808", "9007199254740993", "9007199254740992", "1"],
  real: ["0.1", "0.2", "-0", "0", "3.4028235e38", "NaN", "Infinity", "-Infinity", "16777216"],
  "double precision": [
    "0.1",
    "0.30000000000000004",
    "0.3",
    "NaN",
    "Infinity",
    "-Infinity",
    "5e-324",
  ],
  numeric: ["1.10", "1.1", "123456789012345678901234567890.123", "NaN", "Infinity", "-Infinity"],
  "numeric(10,2)": ["1.10", "-3.25", "99999999.99"],
  text: ["", " ", "a", "A", "b", "é", "日本", "a'b", 'x"y', "a\\b", "10", "9", "a\nb"],
  "character varying(20)": ["", "a", "a ", "B", "b"],
  "character(5)": ["", "a", "ab", "ab   ", "B", "abcde"],
  citext: ["", "a", "A", "b", "B", "aB"],
  name: ["", "a", "B", "Z"],
  boolean: ["true", "false"],
  date: ["2024-02-29", "infinity", "-infinity", "0044-03-15 BC", "12024-01-01"],
  timestamp: ["2024-01-01 00:00:00.000001", "2024-01-01 00:00:00", "infinity", "-infinity"],
  "timestamp(3)": ["2024-01-01 00:00:00.123", "2024-01-01 00:00:00"],
  timestamptz: ["2024-01-01 00:00:00.123456+07", "2024-01-01 00:00:00+00", "infinity"],
  uuid: ["11111111-2222-3333-4444-555555555555", "00000000-0000-0000-0000-000000000000"],
  'text collate "C"': ["a", "B", "_", "é", ""],
  "text collate public.loose": ["a", "A", "b", "B", ""],
};
const TYPES = Object.keys(VALUES);
const literal = (v: string) => `'${v.replaceAll("'", "''")}'`;

const typeTables = TYPES.map((type, i) => {
  const base = type.replace(/ collate .*/, "");
  const rows = [...(VALUES[type] ?? []), ...(VALUES[type] ?? [])].map(
    (v) => `(${literal(v)}::${base})`,
  );
  return `
    create table s.t${i} (id integer primary key, v ${type}, geom geometry(Point, 4326));
    insert into s.t${i} select row_number() over (order by md5(n::text)), v, null
      from (select v, row_number() over () as n from (values ${rows.join(", ")}, (null), (null), (null)) as x(v)) as y;`;
}).join("\n");

const TABLES = `
  create extension citext;
  create collation public.loose (provider = icu, locale = 'und-u-ks-level2', deterministic = false);
  create schema s;
  ${typeTables}

  create table s.big (
    id integer primary key, n integer, opt integer, plain integer, region text not null,
    geom geometry(Point, 4326)
  );
  insert into s.big select i, (i * 7919) % 5003, case when i % 4 = 0 then i % 100 end, i % 1000,
    case when i % 10 = 0 then 'East' else 'West' end,
    ST_SetSRID(ST_MakePoint(i % 100, i % 50), 4326)
    from generate_series(1, 30000) as i;
  create index on s.big (n);
  create index on s.big (opt desc);
  analyze s.big;

  create table s.idx (
    id integer primary key, good integer, vc varchar(10), ch char(5), second integer,
    partial integer, expr integer, hashed integer, inc integer,
    pattern text, coll text, ci citext, citext_as_text citext, c_text text collate "C",
    geom geometry(Point, 4326)
  );
  create index on s.idx (good desc nulls last, second);
  create index on s.idx (vc);
  create index on s.idx (ch);
  create index on s.idx (partial) where partial > 0;
  create index on s.idx ((expr + 1));
  create index on s.idx using hash (hashed);
  create index on s.idx (good) include (inc);
  create index on s.idx (pattern text_pattern_ops);
  create index on s.idx (coll collate "C");
  create index on s.idx (ci);
  create index on s.idx (citext_as_text text_ops);
  create index on s.idx (c_text);

  create table s.parent (id integer primary key, n integer, geom geometry(Point, 4326));
  create table s.child () inherits (s.parent);
  create index on s.parent (n);
  create table s.parted (id integer, n integer, geom geometry(Point, 4326), primary key (id))
    partition by range (id);
  create table s.parted_1 partition of s.parted for values from (0) to (1000);
  create index on s.parted (n);
  create view s.seen as select * from s.big;

  create table s.utm (id integer primary key, geom geometry(Point, 32748));
  insert into s.utm values (1, ST_SetSRID(ST_MakePoint(700000, 9300000), 32748));

  create table s.keys (
    code text primary key, ci citext not null unique, v integer, geom geometry(Point, 4326)
  );
  insert into s.keys select k, k, null, null from unnest(array['a', 'B', 'c', 'D', 'e']) as k;

  create table s.long (id integer primary key, v text, geom geometry(Point, 4326));
  insert into s.long values (1, repeat('é', 1000)), (2, repeat('é', 1001)), (3, 'z');

  grant usage on schema s to karta_app;
  grant select on all tables in schema s to karta_app;
`;

const WGS84 = { srid: 4326, latLon: false };
const pgType = (type: string) =>
  type
    .replace(/ collate .*/, "")
    .replace(/^timestamptz$/, "timestamp with time zone")
    .replace(/^timestamp(\(3\))?$/, "timestamp$1 without time zone");

describe.skipIf(!adminUrl)("sorted pages (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let data: DataService;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await testDb.query("superuser", TABLES);
    db = createDb(testDb.urlFor("karta_app"), "10s");
    data = createDataService(db);
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  /** A layer over a table, with only what the data service reads. */
  function layer(
    table: string,
    attributes: Record<string, string>,
    over: Partial<CachedLayer> = {},
  ): CachedLayer {
    return {
      id: table,
      slug: table,
      sourceSchema: "s",
      sourceTable: table,
      geometryColumn: "geom",
      srid: 4326,
      primaryKey: "id",
      featureIdColumn: null,
      attributes: Object.entries(attributes).map(([name, type]) => ({ name, type })),
      ...over,
    } as CachedLayer;
  }

  const big = () =>
    layer("big", {
      id: "integer",
      n: "integer",
      opt: "integer",
      plain: "integer",
      region: "text",
    });

  const query = (l: CachedLayer, sort: Sort, over: Partial<FeatureQuery> = {}): FeatureQuery => ({
    layer: l,
    rowFilter: null,
    filters: [],
    limit: 3,
    crs: WGS84,
    sort,
    ...over,
  });

  /** Every page to the end: the ids in order. */
  async function pages(q: FeatureQuery): Promise<unknown[]> {
    const ids: unknown[] = [];
    let next: string | undefined;
    for (let i = 0; i < 200; i++) {
      const cursor = next === undefined ? undefined : decodeCursor(next);
      if (next !== undefined) expect(cursor).toBeDefined();
      const page = await data.items({ ...q, ...(cursor ? { cursor } : {}) });
      expect(page.prev).toBeUndefined();
      expect(page.rows.length).toBeLessThanOrEqual(q.limit);
      ids.push(...page.rows.map((r) => r.id));
      next = page.next;
      if (next === undefined) return ids;
      expect(page.rows).toHaveLength(q.limit);
    }
    throw new Error("the pages do not end");
  }

  async function ordered(table: string, column: string, desc: boolean, where = "true", id = "id") {
    const dir = desc ? "desc" : "asc";
    const { rows } = await testDb.query(
      "superuser",
      `select ${id} as id from s.${table} where ${where} order by ${column} ${dir} nulls last, ${id} ${dir}`,
    );
    return rows.map((r) => r.id);
  }

  it.each(TYPES)("pages %s with ties and nulls, both ways", async (type) => {
    const table = `t${TYPES.indexOf(type)}`;
    const l = layer(table, { id: "integer", v: pgType(type) });
    for (const desc of [false, true]) {
      const expected = await ordered(table, "v", desc);
      for (const limit of [1, 2, 5, expected.length, 200]) {
        expect(await pages(query(l, { attr: "v", desc }, { limit })), `${desc} ${limit}`).toEqual(
          expected,
        );
      }
    }
  });

  it("sorts by the feature id itself, and breaks ties by a text or citext id", async () => {
    const l = layer("t0", { id: "integer", v: "smallint" });
    expect(await pages(query(l, { attr: "id", desc: true }))).toEqual(
      await ordered("t0", "id", true),
    );
    for (const id of ["code", "ci"]) {
      const keys = layer(
        "keys",
        { code: "text", ci: "citext", v: "integer" },
        { primaryKey: "code", featureIdColumn: id },
      );
      for (const desc of [false, true]) {
        expect(await pages(query(keys, { attr: "v", desc }, { limit: 2 }))).toEqual(
          await ordered("keys", "v", desc, "true", id),
        );
      }
    }
  });

  it("sorts under a row rule, with a filter and a bbox", async () => {
    const rowFilter: RowRule = { attr: "region", op: "eq", value: "East" };
    const where = "region = 'East' and plain < 200 and ST_X(geom) between 10 and 60";
    for (const attr of ["n", "opt", "plain"]) {
      for (const desc of [false, true]) {
        const q = query(
          big(),
          { attr, desc },
          {
            rowFilter,
            filters: [{ attr: "plain", op: "lt", value: 200 }],
            bbox: { box: [10, -90, 60, 90], crs: WGS84 },
            limit: 50,
          },
        );
        const expected = await ordered("big", attr, desc, where);
        expect(expected.length).toBeGreaterThan(100);
        expect(await pages(q), `${attr} ${desc}`).toEqual(expected);
      }
    }
  });

  interface Plan {
    "Node Type": string;
    "Index Name"?: string;
    "Index Cond"?: string;
    "Actual Rows"?: number;
    "Actual Loops"?: number;
    "Subplan Name"?: string;
    Plans?: Plan[];
  }

  /** The scan of the table in each part, by part. */
  async function scans(q: FeatureQuery) {
    const { sql, params } = new PgDialect().sqlToQuery(itemsSql(q));
    const { rows } = await db.$client.query(`explain (analyze, format json) ${sql}`, params);
    const found = new Map<string, Plan>();
    const walk = (plan: Plan, part: string) => {
      const here = plan["Subplan Name"]?.replace(/^CTE /, "") ?? part;
      if (/^(Seq|Index|Index Only|Bitmap Heap) Scan$/.test(plan["Node Type"]))
        found.set(here, plan);
      for (const child of plan.Plans ?? []) walk(child, here);
    };
    walk(rows[0]["QUERY PLAN"][0].Plan, "");
    return found;
  }

  it("reads only the page through the index, first and later, both ways", async () => {
    for (const [attr, index] of [
      ["n", "big_n_idx"],
      ["opt", "big_opt_idx"],
    ] as const) {
      for (const desc of [false, true]) {
        const q = query(big(), { attr, desc }, { limit: 50 });
        let cursor: Cursor | undefined;
        for (const page of ["first", "second"]) {
          const plans = await scans({ ...q, ...(cursor ? { cursor } : {}) });
          const label = `${attr} ${desc} ${page}`;
          const valued = plans.get("valued");
          expect(valued, label).toMatchObject({ "Index Name": index });
          expect(valued?.["Actual Rows"], label).toBeLessThan(1000);
          if (cursor)
            expect(valued?.["Index Cond"], label).toContain(`(${attr} ${desc ? "<" : ">"}= `);
          // The rows without a value are not read while the first part fills the page.
          expect(plans.get("empty")?.["Actual Loops"] ?? 0, label).toBe(0);
          cursor = decodeCursor(
            (await data.items({ ...q, ...(cursor ? { cursor } : {}) })).next ?? "",
          );
          expect(cursor).toBeDefined();
        }
      }
    }
  });

  it("does not read the rows with a value once a page ended among the nulls", async () => {
    const plans = await scans(
      query(big(), { attr: "opt", desc: false }, { cursor: { s: "opt", v: null, k: "10" } }),
    );
    expect(plans.get("valued")?.["Actual Loops"] ?? 0).toBe(0);
    expect(plans.get("empty")?.["Actual Loops"]).toBe(1);
  });

  it("counts only indexes that serve the column's order", async () => {
    const strict = createDataService(db, { sortMaxRows: 0 });
    const idx = layer("idx", {
      id: "integer",
      good: "integer",
      vc: "character varying(10)",
      ch: "character(5)",
      second: "integer",
      partial: "integer",
      expr: "integer",
      hashed: "integer",
      inc: "integer",
      pattern: "text",
      coll: "text",
      ci: "citext",
      citext_as_text: "citext",
      c_text: "text",
    });
    expect(await strict.sorting(idx)).toEqual({
      columns: ["id", "good", "vc", "ch", "ci", "c_text"],
      limited: "too_large",
    });
    const n = { id: "integer", n: "integer" };
    expect((await strict.sorting(layer("parent", n))).columns).toEqual([]);
    expect((await strict.sorting(layer("parted", n))).columns).toEqual(["id", "n"]);
    expect((await strict.sorting(layer("seen", n))).columns).toEqual([]);
  });

  it("allows any column up to the row limit, by the planner's estimate", async () => {
    const under = createDataService(db, { sortMaxRows: 30_000 });
    expect(await under.sorting(big())).toEqual({
      columns: ["id", "n", "opt", "plain", "region"],
      limited: null,
    });
    // Never analysed, and a view: both have an estimate.
    expect((await under.sorting(layer("long", { id: "integer", v: "text" }))).limited).toBeNull();
    expect((await under.sorting(layer("seen", { id: "integer" }))).columns).toEqual(["id"]);

    const over = createDataService(db, { sortMaxRows: 29_999 });
    expect(await over.sorting(big())).toEqual({
      columns: ["id", "n", "opt"],
      limited: "too_large",
    });
    await expect(over.items(query(big(), { attr: "plain", desc: false }))).rejects.toMatchObject({
      code: "sort_not_available",
    });
    expect((await over.items(query(big(), { attr: "n", desc: false }))).rows).toHaveLength(3);
    const noId = { ...big(), primaryKey: null };
    await expect(under.items(query(noId, { attr: "n", desc: false }))).rejects.toMatchObject({
      code: "sort_not_available",
    });
  });

  it("refuses to page past a value too long for a cursor", async () => {
    const l = layer("long", { id: "integer", v: "text" });
    const sort = { attr: "v", desc: false };
    const first = await data.items(query(l, sort, { limit: 1 }));
    // 1,000 characters fit, though they are 2,000 bytes.
    const cursor = decodeCursor(first.next ?? "") as Cursor;
    expect(cursor).toMatchObject({ s: "v", v: "é".repeat(1000), k: "1" });
    const second = query(l, sort, { limit: 1, cursor });
    await expect(data.items(second)).rejects.toMatchObject({ code: "sort_not_available" });
    // The last page needs no cursor, however long its value.
    const filters: RowRule[] = [{ attr: "id", op: "lt", value: 3 }];
    expect((await data.items({ ...second, filters })).rows.map((r) => r.id)).toEqual([2]);
  });

  it("answers a parameter error for a geometry the layer's system cannot hold", async () => {
    const utm = layer("utm", { id: "integer" }, { srid: 32748 });
    const crs = { srid: 32632, latLon: false };
    const over = {
      filters: [
        {
          op: "meets" as const,
          geometry: { type: "Point" as const, coordinates: [1e300, 1e300] },
          crs,
        },
      ],
    };
    const { sort: _, ...unsorted } = query(utm, { attr: "id", desc: false }, over);
    for (const run of [
      () => data.items(unsorted),
      () => data.items(query(utm, { attr: "id", desc: false }, over)),
      () => data.count(unsorted),
    ]) {
      await expect(run()).rejects.toMatchObject({ code: "invalid_parameter" });
    }
  });

  it("answers invalid_cursor for a cursor of another sort, or one tampered with", async () => {
    const l = layer("t1", { id: "integer", v: "integer" });
    const asc = { attr: "v", desc: false };
    const cursors: Cursor[] = [
      { s: "-v", v: "1", k: "1" },
      { s: "id", v: "1", k: "1" },
      { k: 1, d: "next" },
      { o: 1 },
      { s: "v", v: "abc", k: "1" },
      { s: "v", v: "99999999999", k: "1" },
      { s: "v", v: "1", k: "x" },
      { s: "v", v: "1", k: "9223372036854775807" },
    ];
    for (const cursor of cursors) {
      const again = decodeCursor(encodeCursor(cursor)) as Cursor;
      await expect(
        data.items(query(l, asc, { cursor: again })),
        JSON.stringify(cursor),
      ).rejects.toMatchObject({ code: "invalid_cursor" });
    }
    const { sort: _, ...unsorted } = query(l, asc, { cursor: { s: "v", v: "1", k: "1" } });
    await expect(data.items(unsorted)).rejects.toMatchObject({ code: "invalid_cursor" });
    await expect(data.features(unsorted)).rejects.toMatchObject({ code: "invalid_cursor" });
  });
});
