import { describe, expect, it } from "vitest";
import { type ParsedCrs, parseCrs } from "../data/crs.js";
import { ParamError, type ParamLayer } from "../data/params.js";
import { parseFilter } from "./parse.js";
import type { FilterLang, FilterNode } from "./types.js";

const CRS84: ParsedCrs = { srid: 4326, latLon: false };
const EPSG4326 = parseCrs("http://www.opengis.net/def/crs/EPSG/0/4326") as ParsedCrs;

const EVIL = `a"; drop table x; --`;
const LAYER: ParamLayer = {
  geometryColumn: "geometry",
  attributes: [
    { name: "geometry", type: "geometry(Point,4326)" },
    { name: "floors", type: "integer" },
    { name: "big", type: "bigint" },
    { name: "taxes", type: "numeric(10,2)" },
    { name: "ratio", type: "double precision" },
    { name: "owner", type: "text" },
    { name: "material", type: "character varying(20)" },
    { name: "swimming_pool", type: "boolean" },
    { name: "built", type: "date" },
    { name: "updated", type: "timestamp with time zone" },
    { name: "local", type: "timestamp without time zone" },
    { name: "id", type: "uuid" },
    { name: "tags", type: "text[]" },
    { name: "eo:cloud_cover", type: "double precision" },
    { name: "landsat:wrs_row", type: "integer" },
    { name: "landsat:wrs_path", type: "integer" },
    { name: "landsat:scene_id", type: "text" },
    { name: "eo:instrument", type: "text" },
    { name: "date", type: "date" },
    { name: "Name", type: "text" },
    { name: "Größe", type: "integer" },
    { name: "and", type: "integer" },
    { name: "limit", type: "integer" },
    { name: EVIL, type: "text" },
  ],
};

const parse = (text: string, lang: FilterLang = "cql2-text", crs = CRS84) =>
  parseFilter(LAYER, text, { lang, crs });
const json = (value: unknown, crs = CRS84) => parse(JSON.stringify(value), "cql2-json", crs);
const refused = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    expect(e).toBeInstanceOf(ParamError);
    return (e as Error).message;
  }
  throw new Error("not refused");
};
const compare = (attr: string, operator: string, value: unknown) =>
  ({ op: "compare", attr, operator, value }) as FilterNode;
const p = (property: string) => ({ property });

/** Numbers as numbers, so the two encodings' trees can be compared. */
const plain = (node: FilterNode): unknown =>
  JSON.parse(JSON.stringify(node), (_key, v) =>
    typeof v === "string" && /^[+-]?[\d.]+$/.test(v) ? Number(v) : v,
  );

describe("examples of the CQL2 standard, in both encodings", () => {
  const polygon = [
    [
      [-10, -10],
      [10, -10],
      [10, 10],
      [-10, -10],
    ],
  ];
  const cases: [string, unknown][] = [
    [
      "landsat:scene_id = 'LC82030282019133LGN00'",
      { op: "=", args: [p("landsat:scene_id"), "LC82030282019133LGN00"] },
    ],
    ["eo:instrument LIKE 'OLI%'", { op: "like", args: [p("eo:instrument"), "OLI%"] }],
    [
      "eo:cloud_cover < 0.1 AND landsat:wrs_row=28 AND landsat:wrs_path=203",
      {
        op: "and",
        args: [
          { op: "<", args: [p("eo:cloud_cover"), 0.1] },
          { op: "=", args: [p("landsat:wrs_row"), 28] },
          { op: "=", args: [p("landsat:wrs_path"), 203] },
        ],
      },
    ],
    [
      "eo:cloud_cover=0.1 OR eo:cloud_cover=0.2",
      {
        op: "or",
        args: [
          { op: "=", args: [p("eo:cloud_cover"), 0.1] },
          { op: "=", args: [p("eo:cloud_cover"), 0.2] },
        ],
      },
    ],
    ["eo:cloud_cover IN (0.1,0.2)", { op: "in", args: [p("eo:cloud_cover"), [0.1, 0.2]] }],
    [
      "    eo:cloud_cover BETWEEN 0.1 AND 0.2\nAND landsat:wrs_row=28\nAND landsat:wrs_path=203",
      {
        op: "and",
        args: [
          { op: "between", args: [p("eo:cloud_cover"), 0.1, 0.2] },
          { op: "=", args: [p("landsat:wrs_row"), 28] },
          { op: "=", args: [p("landsat:wrs_path"), 203] },
        ],
      },
    ],
    ["floors>5", { op: ">", args: [p("floors"), 5] }],
    ["taxes <= 500", { op: "<=", args: [p("taxes"), 500] }],
    [
      "owner NOT LIKE '%Mike%'",
      { op: "not", args: [{ op: "like", args: [p("owner"), "%Mike%"] }] },
    ],
    ["swimming_pool = true", { op: "=", args: [p("swimming_pool"), true] }],
    [
      "swimming_pool=true AND (floors>5 \n OR  material LIKE 'brick%'\n OR  material LIKE '%brick')",
      {
        op: "and",
        args: [
          { op: "=", args: [p("swimming_pool"), true] },
          {
            op: "or",
            args: [
              { op: ">", args: [p("floors"), 5] },
              { op: "like", args: [p("material"), "brick%"] },
              { op: "like", args: [p("material"), "%brick"] },
            ],
          },
        ],
      },
    ],
    [
      "NOT (floors<5) OR swimming_pool=true",
      {
        op: "or",
        args: [
          { op: "not", args: [{ op: "<", args: [p("floors"), 5] }] },
          { op: "=", args: [p("swimming_pool"), true] },
        ],
      },
    ],
    [
      "S_INTERSECTS(geometry,POLYGON((-10.0 -10.0,10.0 -10.0,10.0 10.0,-10.0 -10.0)))",
      { op: "s_intersects", args: [p("geometry"), { type: "Polygon", coordinates: polygon }] },
    ],
    [
      "S_INTERSECTS(geometry,POINT(36.319836 32.288087))",
      {
        op: "s_intersects",
        args: [p("geometry"), { type: "Point", coordinates: [36.319836, 32.288087] }],
      },
    ],
    [
      `S_INTERSECTS("geometry", BBOX(-128.098193, -1.1, -99999.0, 180.0, 90.0, 100000.0))`,
      {
        op: "s_intersects",
        args: [p("geometry"), { bbox: [-128.098193, -1.1, -99999.0, 180.0, 90.0, 100000.0] }],
      },
    ],
    [
      `"id" <> 'fa7e1920-9107-422d-a3db-c468cbc5d6df'`,
      { op: "<>", args: [p("id"), "fa7e1920-9107-422d-a3db-c468cbc5d6df"] },
    ],
    [
      'NOT "floors" BETWEEN 10 AND 20',
      { op: "not", args: [{ op: "between", args: [p("floors"), 10, 20] }] },
    ],
    [
      "floors NOT IN (1,2,3,4)",
      { op: "not", args: [{ op: "in", args: [p("floors"), [1, 2, 3, 4]] }] },
    ],
    ["updated IS NULL", { op: "isNull", args: [p("updated")] }],
    ["geometry IS NOT NULL", { op: "not", args: [{ op: "isNull", args: [p("geometry")] }] }],
    ["built >= date('1970-01-01')", { op: ">=", args: [p("built"), { date: "1970-01-01" }] }],
    [
      "updated > TIMESTAMP('2012-08-10T05:30:00.000000Z')",
      { op: ">", args: [p("updated"), { timestamp: "2012-08-10T05:30:00.000000Z" }] },
    ],
  ];
  it.each(cases)("%s", (text, expected) => {
    expect(plain(parse(text))).toEqual(plain(json(expected)));
  });

  it("refuses the examples of classes that are not served", () => {
    for (const text of [
      "avg(windSpeed) < 4",
      "floors-150.0 > 0",
      "floors > (taxes-1)",
      "CASEI(owner) IN (CASEI('Οδος'),CASEI('Straße'))",
      "owner LIKE CASEI('FOO%')",
      "ACCENTI(owner) = ACCENTI('débárquér')",
      "S_WITHIN(geometry,BBOX(-118,33.8,-117.9,34))",
      "T_BEFORE(built, DATE('2015-01-01'))",
      "A_CONTAINS(tags, ('a','b'))",
      "0 = (floors % 2)",
      "FALSE <> Bar(geometry, 100)",
      "Foo(geometry) = TRUE",
      "taxes = floors",
      "floors = 2 * 3",
      "floors = 6 div 2",
    ]) {
      refused(() => parse(text));
    }
    for (const op of ["casei", "avg", "+", "s_within", "t_after", "a_equals", "isnull", "AND"]) {
      refused(() => json({ op, args: [p("floors"), 1] }));
    }
  });
});

describe("cql2-text", () => {
  it("binds NOT before AND before OR", () => {
    expect(parse("floors=1 OR floors=2 AND NOT floors=3")).toEqual({
      any: [
        compare("floors", "eq", "1"),
        { all: [compare("floors", "eq", "2"), { not: compare("floors", "eq", "3") }] },
      ],
    });
  });

  it("reads keywords in any case, and names exactly", () => {
    expect(parse("floors iS nOt nUlL aNd swimming_pool = TrUe")).toEqual({
      all: [{ not: { attr: "floors", op: "is_null" } }, compare("swimming_pool", "eq", true)],
    });
    expect(parse("Name = 'x'")).toEqual(compare("Name", "eq", "x"));
    expect(refused(() => parse("name = 'x'"))).toContain("case-sensitive");
    expect(parse("Größe>=-5")).toEqual(compare("Größe", "ge", "-5"));
  });

  it("reads quoted names: keywords, spaces and doubled quotes", () => {
    expect(parse('"and" = 1')).toEqual(compare("and", "eq", "1"));
    expect(parse("date = DATE('2024-02-29')")).toEqual(compare("date", "eq", "2024-02-29"));
    expect(parse(`"${EVIL.replaceAll('"', '""')}" = 'x'`)).toEqual(compare(EVIL, "eq", "x"));
  });

  it("decodes the escapes of a string (/req/cql2-text/escaping)", () => {
    const cases: [string, string][] = [
      ["O''Neil", "O'Neil"],
      ["O\\'Neil", "O'Neil"],
      ["", ""],
      ["''", "'"],
      ["\\a\\b\\t\\n\\v\\f\\r", "\x07\b\t\n\v\f\r"],
      ["a\\\\", "a\\"],
      ["\\\\n", "\\n"],
      ["\\\\''", "\\'"],
      ["100\\%\\_\\x", "100\\%\\_\\x"],
      ["é\\é", "é\\é"],
    ];
    for (const [written, value] of cases) {
      expect(parse(`owner = '${written}'`), written).toEqual(compare("owner", "eq", value));
    }
    for (const open of ["'abc", "'abc\\'", "'", "'\\"]) {
      expect(
        refused(() => parse(`owner = ${open}`)),
        open,
      ).toContain("not closed");
    }
  });

  it("leaves the escapes of a LIKE pattern to LIKE", () => {
    const pattern = (written: string) => parse(`owner LIKE '${written}'`);
    const like = (text: string) => ({ op: "like", attr: "owner", pattern: text });
    expect(pattern("100\\%\\_")).toEqual(like("100\\%\\_"));
    expect(pattern("a\\\\")).toEqual(like("a\\\\"));
    expect(pattern("a\\tb\\'c''")).toEqual(like("a\tb'c'"));
  });

  it("keeps every digit of a number", () => {
    expect(parse("big = 9223372036854775807")).toEqual(compare("big", "eq", "9223372036854775807"));
    expect(parse("ratio > 1.5E-3")).toEqual(compare("ratio", "gt", "1.5E-3"));
    expect(parse("ratio > .5")).toEqual(compare("ratio", "gt", ".5"));
    for (const n of ["1e400", "1e-400", "0e-99999", "1".repeat(101)]) {
      expect(
        refused(() => parse(`ratio = ${n}`)),
        n,
      ).toContain("out of range");
    }
  });

  it("reads every geometry, with or without Z, and drops heights", () => {
    const geometry = (wkt: string) => {
      const node = parse(`s_intersects(geometry, ${wkt})`);
      return "op" in node && node.op === "meets" ? node.geometry : undefined;
    };
    expect(geometry("POINT Z (1 2 3)")).toEqual({ type: "Point", coordinates: [1, 2] });
    expect(geometry("PointZ(1 2 3)")).toEqual({ type: "Point", coordinates: [1, 2] });
    const points = {
      type: "MultiPoint",
      coordinates: [
        [1, 2],
        [3, 4],
      ],
    };
    expect(geometry("MULTIPOINT((1 2),(3 4))")).toEqual(points);
    expect(geometry("MULTIPOINT(1 2, 3 4)")).toEqual(points);
    expect(geometry("LINESTRING(1 2 9,3 4 9)")?.type).toBe("LineString");
    expect(geometry("MULTILINESTRING((1 2,3 4),(5 6,7 8))")).toEqual({
      type: "MultiLineString",
      coordinates: [
        [
          [1, 2],
          [3, 4],
        ],
        [
          [5, 6],
          [7, 8],
        ],
      ],
    });
    expect(geometry("MULTIPOLYGON(((0 0,1 0,1 1,0 0)))")?.type).toBe("MultiPolygon");
    expect(geometry("GEOMETRYCOLLECTION(POINT(1 2),LINESTRING(1 2,3 4))")).toEqual({
      type: "GeometryCollection",
      geometries: [
        { type: "Point", coordinates: [1, 2] },
        {
          type: "LineString",
          coordinates: [
            [1, 2],
            [3, 4],
          ],
        },
      ],
    });
  });

  it("takes S_INTERSECTS in either order", () => {
    expect(parse("S_INTERSECTS(POINT(1 2), geometry)")).toEqual(
      parse("S_INTERSECTS(geometry, POINT(1 2))"),
    );
  });

  it("says what is wrong", () => {
    const cases: [string, string][] = [
      ["", "empty"],
      ["  ", "empty"],
      ["5 < floors", "put it before the constant"],
      ["TRUE = swimming_pool", "put it before the constant"],
      ["floors", "a comparison"],
      ["floors =", "ends where"],
      ["floors = 1 floors = 2", "AND, OR or the end"],
      ["(floors = 1", "ends where “)”"],
      ["floors = 1)", "AND, OR"],
      ["owner = West", "single quotes"],
      ["floors NOT = 1", "LIKE, BETWEEN or IN"],
      ["floors IN ()", "a constant"],
      ["floors ; 1", "unexpected “;”"],
      ["floors - 1 = 2", "Arithmetic"],
      ["floors -1 = 2", "Arithmetic"],
      ["owner = 'a\0b'", "NUL"],
      ["nope = 1", "not a queryable"],
      ["tags = 'a'", "not a queryable"],
      ["limit = 1", "not a queryable"],
      ["geometry = 'x'", "is the geometry"],
      ["S_INTERSECTS(owner, POINT(1 2))", "it is “geometry”"],
      ["S_INTERSECTS(geometry, geometry)", "one geometry"],
      ["S_INTERSECTS(geometry, POINT EMPTY)", "should be"],
    ];
    for (const [text, message] of cases) {
      expect(
        refused(() => parse(text)),
        text,
      ).toContain(message);
    }
  });
});

describe("types", () => {
  it("accepts text for dates, timestamps and UUIDs", () => {
    expect(parse("built = '2024-01-31'")).toEqual(compare("built", "eq", "2024-01-31"));
    expect(parse("updated < '2024-01-31T10:00:00+02:00'")).toEqual(
      compare("updated", "lt", "2024-01-31T10:00:00+02:00"),
    );
    expect(parse("local < TIMESTAMP('2024-01-31T10:00:00Z')")).toEqual(
      compare("local", "lt", "2024-01-31T10:00:00Z"),
    );
    expect(parse("owner < 'm'")).toEqual(compare("owner", "lt", "m"));
  });

  it("refuses a constant of another type, saying what to write", () => {
    const cases: [string, string][] = [
      ["floors = '5'", "without quotes"],
      ["owner = 5", "in quotes"],
      ["id = 5", "in quotes"],
      ["id = 'x'", "UUID"],
      ["swimming_pool = 1", "cannot be compared with a number"],
      ["swimming_pool = 'true'", "without quotes"],
      ["floors = TRUE", "true or false"],
      ["built = 2024", "with a number"],
      ["built = TIMESTAMP('2024-01-01T00:00:00Z')", "DATE("],
      ["updated = DATE('2024-01-01')", "TIMESTAMP("],
      ["owner = DATE('2024-01-01')", "not a date"],
      ["built = DATE('2024-02-30')", "YYYY-MM-DD"],
      ["updated = TIMESTAMP('2024-01-01T00:00:00+02:00')", "UTC"],
      ["updated = '2024-01-01T00:00:00+20:00'", "date and time"],
      ["owner BETWEEN 'a' AND 'b'", "numbers only"],
      ["built BETWEEN DATE('2024-01-01') AND DATE('2024-01-02')", "numbers only"],
      ["floors LIKE '5%'", "not text"],
      ["owner LIKE 'a\\'", "not closed"],
      ["floors IN (1, 'a')", "without quotes"],
    ];
    for (const [text, message] of cases) {
      expect(
        refused(() => parse(text)),
        text,
      ).toContain(message);
    }
  });

  it("refuses a pattern that ends in a lone backslash", () => {
    const like = (pattern: string) => json({ op: "like", args: [p("owner"), pattern] });
    expect(refused(() => like("a\\"))).toContain("backslash");
    expect(refused(() => like("\\"))).toContain("backslash");
    expect(refused(() => like("a\\\\\\"))).toContain("backslash");
    expect(like("a\\\\")).toEqual({ op: "like", attr: "owner", pattern: "a\\\\" });
  });
});

describe("cql2-json", () => {
  it("keeps every digit of a number", () => {
    const equal = (attr: string, n: string) =>
      parse(`{"op":"=","args":[{"property":"${attr}"},${n}]}`, "cql2-json");
    for (const n of ["9007199254740993", "9223372036854775807", "0.12345678901234567890", "1E5"]) {
      expect(equal("big", n)).toEqual(compare("big", "eq", n));
    }
    expect(refused(() => equal("ratio", "1e999"))).toContain("out of range");
    expect(
      parse('{"op":"in","args":[{"property":"big"},[1,9007199254740993]]}', "cql2-json"),
    ).toEqual({ attr: "big", op: "in", values: ["1", "9007199254740993"] });
  });

  it("answers for objects where a word should be", () => {
    for (const odd of [{ toString: 1 }, { toString: null }, [], null, 5]) {
      refused(() => json({ op: odd, args: [p("floors"), 1] }));
      refused(() => json({ op: "=", args: [{ op: odd }, 1] }));
      refused(() => json({ op: "=", args: [p("floors"), { op: odd }] }));
      refused(() => json({ op: "s_intersects", args: [p("geometry"), { type: odd }] }));
      refused(() => json({ op: "s_intersects", args: [p("geometry"), { op: odd }] }));
    }
    expect(
      refused(() => json({ op: "=", args: [{ op: "x".repeat(500) }, 1] })).length,
    ).toBeLessThan(200);
  });

  it("refuses what is not CQL2 JSON", () => {
    for (const text of [
      "{",
      "null",
      "1",
      '"a"',
      "[]",
      "{}",
      '{"op":"and"}',
      '{"op":"and","args":[]}',
    ]) {
      refused(() => parse(text, "cql2-json"));
    }
    refused(() => json({ op: "=", args: [p("floors"), 1, 2] }));
    refused(() => json({ op: "=", args: [p("floors"), null] }));
    refused(() => json({ op: "=", args: [p("floors"), { text: "5" }] }));
    refused(() => json({ op: "in", args: [p("floors"), []] }));
    refused(() => json({ op: "=", args: [p("floors"), 1], extra: true }));
    refused(() => json({ op: "=", args: [{ property: ["floors"] }, 1] }));
    refused(() => json({ op: "=", args: [p("owner"), "a\0"] }));
    refused(() => json({ op: "=", args: [p("owner"), "\ud800"] }));
  });

  it("takes no operator, name or member from the prototype", () => {
    for (const key of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
      refused(() => json({ op: key, args: [p("floors"), 1] }));
      refused(() => json({ op: "=", args: [p(key), 1] }));
      refused(() => parse(`${key} = 1`));
      refused(() => parse(`S_INTERSECTS(geometry, ${key}(1 2))`));
      refused(() => parse(`{"op":"=","args":[{"property":"floors"},1],"${key}":{}}`, "cql2-json"));
      refused(() =>
        parse(
          `{"op":"s_intersects","args":[{"property":"geometry"},{"${key}":[1,2]}]}`,
          "cql2-json",
        ),
      );
    }
  });

  it("refuses geometries that cannot be used", () => {
    const at = (geometry: unknown, crs = CRS84) =>
      refused(() => json({ op: "s_intersects", args: [p("geometry"), geometry] }, crs));
    at({ type: "Point", coordinates: [181, 0] });
    at({ type: "Point", coordinates: [0, 91] });
    at({ type: "Point", coordinates: [100, 0] }, EPSG4326);
    at({ type: "Point", coordinates: [1] });
    at({ type: "Point", coordinates: ["1", 2] });
    at({ type: "Point", coordinates: [1, 2], crs: {} });
    at({ type: "LineString", coordinates: [[1, 2]] });
    at({ type: "Polygon", coordinates: [] });
    at({
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [1, 0],
          [0, 0],
        ],
      ],
    });
    expect(
      at({
        type: "Polygon",
        coordinates: [
          [
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 1],
          ],
        ],
      }),
    ).toContain("end where it starts");
    at({ type: "Circle", coordinates: [1, 2] });
    at({
      type: "GeometryCollection",
      geometries: [{ type: "GeometryCollection", geometries: [] }],
    });
    at({ bbox: [1, 2, 3] });
    at({ bbox: [0, 10, 1, 5] });
    at({ bbox: [0, 0, 1, null] });
    refused(() => parse("S_INTERSECTS(geometry, POINT(1e999 0))"));
    refused(() => parse("S_INTERSECTS(geometry, BBOX(0,0,1e999,1))"));
    expect(
      json({ op: "s_intersects", args: [p("geometry"), { bbox: [170, -95, -170, 5] }] }),
    ).toEqual({
      op: "meets_box",
      box: [170, -90, -170, 5],
      crs: CRS84,
    });
  });
});

describe("rule", () => {
  const rule = (value: unknown) => parse(JSON.stringify(value), "rule");
  it("takes the row-rule language over every attribute but the geometry", () => {
    const value = {
      all: [
        { attr: "limit", op: "gt", value: 5 },
        { attr: "tags", op: "not_null" },
      ],
    };
    expect(rule(value)).toEqual(value);
    expect(refused(() => rule({ attr: "geometry", op: "is_null" }))).toContain("attr");
    refused(() => rule({ attr: "owner", op: "like", value: "a%" }));
    refused(() => rule({ op: "constant", value: true }));
  });
  it("refuses constants PostgreSQL would refuse or that JSON rounded", () => {
    refused(() => rule({ not: { attr: "owner", op: "contains", value: "a\0" } }));
    refused(() => rule({ any: [{ attr: "owner", op: "in", values: ["a", "\0"] }] }));
    refused(() => rule({ attr: "updated", op: "gt", value: "2024-01-01T00:00:00+20:00" }));
    refused(() => rule({ attr: "updated", op: "gt", value: "2024-01-01T24:00:00Z" }));
    refused(() => parse('{"attr":"owner","op":"eq","value":"\\ud800"}', "rule"));
    refused(() => parse('{"attr":"owner","op":"contains","value":"a\\udc00"}', "rule"));
    expect(rule({ attr: "owner", op: "eq", value: "😀" })).toMatchObject({ value: "😀" });
  });

  it("refuses only numbers a double cannot hold as written, as the admin's chips do", () => {
    const big = (n: string) => parse(`{"attr":"big","op":"eq","value":${n}}`, "rule");
    for (const n of [
      "10000000000000000",
      "9007199254740992",
      "0.1",
      "1e21",
      "1.50",
      "-0",
      "100e-2",
    ]) {
      expect(big(n), n).toMatchObject({ value: Number(n) });
    }
    for (const n of ["9007199254740993", "0.12345678901234567890", "1e-400"]) {
      expect(
        refused(() => big(n)),
        n,
      ).toContain("value has too many digits");
    }
    expect(
      refused(() =>
        parse('{"any":[{"not":{"attr":"big","op":"in","values":[1,9007199254740993]}}]}', "rule"),
      ),
    ).toContain("any[0].not.values[1]");
  });
});

describe("limits", () => {
  it("allows 32 levels, 50 conditions, 200 values and 1,000 positions, and no more", () => {
    const nested = (n: number) => `${"NOT (".repeat(n)}floors = 1${")".repeat(n)}`;
    parse(nested(32));
    expect(refused(() => parse(nested(33)))).toContain("32 levels");
    const or = (n: number) => Array(n).fill("floors = 1").join(" OR ");
    parse(or(50));
    expect(refused(() => parse(or(51)))).toContain("at most 50");
    const values = (n: number) => `floors IN (${Array(n).fill("1").join(",")})`;
    parse(values(200));
    expect(refused(() => parse(values(201)))).toContain("at most 200");
    const line = (n: number) =>
      `S_INTERSECTS(geometry, LINESTRING(${Array(n).fill("1 2").join(",")}))`;
    parse(line(1000));
    expect(refused(() => parse(`${line(501)} AND ${line(500)}`))).toContain("at most 1000");
    expect(refused(() => parse(`owner = '${"a".repeat(1001)}'`))).toContain("1000 characters");
  });

  it("refuses deep nesting and long input without overflowing or slowing down", () => {
    const n = 200_000;
    const start = performance.now();
    const deep = `${'{"op":"not","args":['.repeat(n)}true${"]}".repeat(n)}`;
    expect(refused(() => parse(deep, "cql2-json"))).toContain("nests too deep");
    const hundred = `${'{"op":"not","args":['.repeat(100)}true${"]}".repeat(100)}`;
    expect(refused(() => parse(hundred, "cql2-json"))).toContain("32 levels");
    refused(() => parse(`${"[".repeat(n)}${"]".repeat(n)}`, "cql2-json"));
    refused(() => parse(`${'{"not":'.repeat(n)}{}${"}".repeat(n)}`, "rule"));
    for (const text of [
      "(".repeat(n),
      "NOT ".repeat(n),
      `owner = ${"'".repeat(2 * n + 1)}`,
      `owner = '${"\\'".repeat(n)}`,
      `"${"a".repeat(n)}`,
      "1".repeat(n),
      `floors = ${"1".repeat(n)}x`,
      `floors = ${"-".repeat(n)}`,
      "a".repeat(n),
      " ".repeat(n),
      `floors = 1${" OR floors = 1".repeat(n / 10)}`,
      `floors${" ".repeat(n)}`,
    ]) {
      refused(() => parse(text));
    }
    expect(performance.now() - start).toBeLessThan(5000);
  });
});
