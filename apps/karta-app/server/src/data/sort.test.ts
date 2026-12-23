import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import type { CachedLayer } from "../catalog/cache.js";
import {
  assertSortable,
  ownCast,
  parseSort,
  type SortFacts,
  sortFactsCache,
  sortingOf,
  sortText,
} from "./sort.js";

const LAYER = {
  attributes: [
    { name: "id", type: "integer" },
    { name: "name", type: "text" },
    { name: "-odd", type: "text" },
    { name: "tags", type: "jsonb" },
    { name: "geom", type: "geometry(Point,4326)" },
  ],
  geometryColumn: "geom",
};
const facts = (small: boolean, ...indexed: string[]): SortFacts => ({
  small,
  indexed: new Set(indexed),
});

describe("the cast to a column's own type (D-164)", () => {
  it("is fixed text without length or precision; undefined for types without an order", () => {
    const cast = (type: string) => {
      const c = ownCast(type);
      return c && new PgDialect().sqlToQuery(c).sql;
    };
    expect(
      Object.fromEntries(
        [
          "smallint",
          "real",
          "double precision",
          "numeric(10,2)",
          "citext",
          "name",
          "character varying(20)",
          "character varying",
          "character(5)",
          "character",
          "timestamp(3) without time zone",
          "timestamp with time zone",
          "uuid",
        ].map((t) => [t, cast(t)]),
      ),
    ).toEqual({
      smallint: "::smallint",
      real: "::real",
      "double precision": "::double precision",
      "numeric(10,2)": "::numeric",
      citext: "::citext",
      name: "::name",
      "character varying(20)": "::text",
      "character varying": "::text",
      "character(5)": "::bpchar",
      character: "::bpchar",
      "timestamp(3) without time zone": "::timestamp",
      "timestamp with time zone": "::timestamptz",
      uuid: "::uuid",
    });
    for (const type of ["jsonb", "text[]", "integer[]", "bytea", "toString", "x); drop table t"]) {
      expect(cast(type), type).toBeUndefined();
    }
  });
});

describe("the sort parameter", () => {
  it("is an attribute, with a minus for descending", () => {
    expect(parseSort(LAYER, "name")).toEqual({ attr: "name", desc: false });
    expect(parseSort(LAYER, "-name")).toEqual({ attr: "name", desc: true });
    for (const text of ["-odd", "--odd"]) expect(sortText(parseSort(LAYER, text))).toBe(text);
  });

  it("refuses unknown attributes and the geometry", () => {
    for (const text of ["", "-", "nope", "-nope", "geom", "-geom", "+name", "name,id"]) {
      expect(() => parseSort(LAYER, text), text).toThrow(/is not an attribute/);
    }
  });
});

describe("what can be sorted", () => {
  it("is every column with an order on a small table, only indexed ones on a large one", () => {
    expect(sortingOf(LAYER, true, facts(true))).toEqual({
      columns: ["id", "name", "-odd"],
      limited: null,
    });
    expect(sortingOf(LAYER, true, facts(false, "id", "tags"))).toEqual({
      columns: ["id"],
      limited: "too_large",
    });
    expect(sortingOf(LAYER, true, facts(false, "id", "name", "-odd")).limited).toBeNull();
    expect(sortingOf(LAYER, false, facts(true, "id"))).toEqual({
      columns: [],
      limited: "no_feature_id",
    });
    const unordered = { attributes: [{ name: "tags", type: "jsonb" }], geometryColumn: "geom" };
    expect(sortingOf(unordered, false, facts(false))).toEqual({ columns: [], limited: null });
  });

  it("says why a column cannot be sorted", () => {
    const refused = (attr: string, hasId: boolean, f: SortFacts) => {
      try {
        assertSortable(LAYER, { attr, desc: false }, sortingOf(LAYER, hasId, f));
        return "sorted";
      } catch (e) {
        expect(e).toMatchObject({ code: "sort_not_available" });
        return (e as Error).message;
      }
    };
    expect(refused("name", true, facts(true))).toBe("sorted");
    expect(refused("tags", true, facts(true))).toMatch(/type has no order/);
    expect(refused("name", false, facts(true))).toMatch(/no feature id/);
    expect(refused("name", true, facts(false))).toMatch(/no index, and the table is too large/);
  });
});

describe("what is remembered of a table", () => {
  const layer = (id: string) => ({ id, sourceSchema: "s", sourceTable: "t" }) as CachedLayer;

  it("is read once per layer until it expires, and again after a failure", async () => {
    let time = 0;
    let reads = 0;
    let fail = false;
    const get = sortFactsCache(
      async () => {
        reads++;
        if (fail) throw new Error("down");
        return facts(true);
      },
      60_000,
      () => time,
    );
    await Promise.all([get(layer("a")), get(layer("a"))]);
    expect(reads).toBe(1);
    await get(layer("b"));
    expect(reads).toBe(2);
    time = 60_000;
    fail = true;
    await expect(get(layer("a"))).rejects.toThrow("down");
    fail = false;
    await get(layer("a"));
    expect(reads).toBe(4);
  });
});
