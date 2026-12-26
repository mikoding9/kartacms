/** The totals of a map's page against plain SQL and counting by hand (D-211 to D-213). */
import {
  type BlockData,
  type ChartBlock,
  type Choices,
  choiceRules,
  type DataBlock,
} from "@karta/job-types/map-data";
import type { MapDesign } from "@karta/job-types/map-design";
import { mapFilterExpression } from "@karta/job-types/map-filter";
import type { RowRule } from "@karta/job-types/row-rule";
import { type FilterSpecification, featureFilter } from "@maplibre/maplibre-gl-style-spec";
import { sql } from "drizzle-orm";
import type { Context } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CachedLayer, CachedMap } from "../catalog/cache.js";
import { createDb, type Db } from "../db/client.js";
import { ApiError } from "../errors.js";
import { rememberAsker } from "../net/asker.js";
import { snapshotOf } from "../testing/catalog.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import type { TileCaller } from "../tiles/types.js";
import { type BlockDataRequest, blockData } from "./block-data.js";
import { createTotalsService, type TotalsService } from "./totals.js";

const LAYER = "11111111-1111-4111-8111-111111111111";
const ANYONE: TileCaller = { kind: "anonymous" };

/** gid, kind, size, share, open, day, seen, tall; x is the gid, y is 0. */
const ROWS: [
  string | null,
  number | null,
  string,
  boolean | null,
  string | null,
  string | null,
  string,
][] = [
  ["Park", 10, "0.1", true, "2024-01-31", "2024-01-31 23:59:59.9+00", "5"],
  ["Park", 20, "0.2", true, "2024-02-01", "2024-02-01 00:00:00+00", "9007199254740993"],
  ["Park", null, "NaN", false, "2024-02-29", "2024-02-01 00:30:00+01", "5"],
  ["O'Neill 100%", 5, "Infinity", false, "2025-06-01", "2025-06-01 12:00:00+00", "6"],
  ['"; drop table t', 7, "0.3", null, null, null, "6"],
  [null, 100, "1", null, "infinity", "infinity", "6"],
  ["", 1, "-1", true, "2023-12-31", "2023-12-31 23:00:00+00", "7"],
];

const layer = {
  id: LAYER,
  slug: "places",
  title: "Places",
  kind: "vector",
  sourceType: "upload",
  sourceSchema: "public",
  sourceTable: "places",
  geometryColumn: "geom",
  srid: 4326,
  primaryKey: "gid",
  featureIdColumn: null,
  visibility: "public",
  mode: "live",
  attributes: [
    { name: "gid", type: "integer" },
    { name: "kind", type: "text" },
    { name: "size", type: "integer" },
    { name: "share", type: "double precision" },
    { name: "open", type: "boolean" },
    { name: "day", type: "date" },
    { name: "seen", type: "timestamp with time zone" },
    { name: "tall", type: "bigint" },
  ],
  fields: [],
} as unknown as CachedLayer;

const page = (...blocks: DataBlock[]): MapDesign => ({
  version: 1,
  panels: [{ id: "panel", place: "left", blocks }],
});
const chart = (over: Partial<ChartBlock>): ChartBlock => ({
  id: "c",
  type: "chart",
  form: "bars",
  layer: LAYER,
  field: "kind",
  rows: "all",
  ...over,
});
const count: DataBlock = { id: "n", type: "number", layer: LAYER, rows: "all" };

describe.skipIf(!adminUrl)("totals of a map's page", () => {
  let test: TestDatabase;
  let db: Db;
  let totals: TotalsService;

  beforeAll(async () => {
    test = await createTestDatabase();
    db = createDb(test.urlFor("superuser"), "30s");
    await db.execute(sql`create schema karta`);
    await db.execute(sql`create table karta.layers (id uuid primary key, revision integer)`);
    await db.execute(sql`insert into karta.layers values (${LAYER}, 1)`);
    await db.execute(sql`create table places (gid integer primary key, kind text, size integer,
      share double precision, open boolean, day date, seen timestamptz, tall bigint,
      geom geometry(Point, 4326))`);
    for (const [i, row] of ROWS.entries()) {
      await db.execute(sql`insert into places values (${i + 1}, ${row[0]}, ${row[1]}, ${row[2]}::float8,
        ${row[3]}, ${row[4]}::date, ${row[5]}::timestamptz, ${row[6]}::bigint,
        ST_SetSRID(ST_MakePoint(${i + 1}, 0), 4326))`);
    }
    totals = createTotalsService(db);
  });
  afterAll(async () => {
    await db?.$client.end();
    await test?.drop();
  });

  function ask(
    design: MapDesign,
    over: Partial<BlockDataRequest> & { map?: CachedMap } = {},
    l = layer,
  ) {
    const map = {
      id: "m",
      slug: "m",
      visibility: "public",
      design,
      layers: [{ layerId: LAYER, filter: null }],
      openedLayerIds: new Set([LAYER]),
      teams: new Map(),
      ...over.map,
    } as unknown as CachedMap;
    const snapshot = snapshotOf({
      layersById: new Map([[LAYER, l]]),
      mapsById: new Map([["m", map]]),
      permissionsByTeam: new Map([
        [
          "team",
          new Map([
            [
              LAYER,
              {
                id: "p",
                rowFilter: { attr: "kind", op: "eq", value: "Park" },
                export: false,
                write: false,
                manage: false,
              },
            ],
          ]),
        ],
      ]),
    });
    return blockData(totals, {
      who: ANYONE,
      snapshot,
      block: design.panels?.[0]?.blocks[0]?.id ?? "",
      bbox: undefined,
      filters: undefined,
      ...over,
      map,
    });
  }
  const refusal = async (asked: Promise<BlockData>) =>
    asked.then(
      () => "answered",
      (e: unknown) => (e instanceof ApiError ? e.code : String(e)),
    );
  const choose = (choices: Choices) => JSON.stringify(choices);

  it("counts, adds, and leaves NaN and the infinities out of sums", async () => {
    const of = async (measure: Extract<DataBlock, { type: "number" }>["measure"]) => {
      const data = await ask(page({ ...count, measure } as DataBlock));
      return data.kind === "number" ? [data.value, data.rows] : [];
    };
    expect(await of(undefined)).toEqual([7, 7]);
    expect(await of({ of: "sum", field: "size" })).toEqual([143, 7]);
    expect(await of({ of: "avg", field: "size" })).toEqual([143 / 6, 7]);
    expect((await of({ of: "sum", field: "share" }))[0]).toBeCloseTo(0.6);
    expect(await of({ of: "max", field: "share" })).toEqual([1, 7]);
    expect(await of({ of: "max", field: "day" })).toEqual(["2025-06-01", 7]);
    expect(await of({ of: "min", field: "seen" })).toEqual(["2023-12-31T23:00:00", 7]);
  });

  it("gives the largest values a part, and the rest one together", async () => {
    expect(await ask(page(chart({ limit: 2 })))).toEqual({
      kind: "parts",
      rows: 7,
      parts: [
        { value: "Park", y: 3 },
        { value: "", y: 1 },
      ],
      rest: { values: 3, y: 3 },
    });
    const average = await ask(page(chart({ limit: 2, measure: { of: "avg", field: "size" } })));
    expect(average).toMatchObject({
      parts: [
        { value: null, y: 100 },
        { value: "Park", y: 15 },
      ],
    });
    expect(average).toMatchObject({ rest: { values: 3, y: null } });
  });

  it("keeps every digit of a big integer, which then can't be chosen", async () => {
    const data = await ask(page(chart({ field: "tall" })));
    expect(data).toMatchObject({ kind: "parts" });
    expect(data.kind === "parts" && data.parts.find((p) => p.inexact)).toEqual({
      value: "9007199254740993",
      y: 1,
      inexact: true,
    });
  });

  it("makes round steps that hold every number", async () => {
    const data = await ask(page(chart({ form: "histogram", field: "size", steps: 5 })));
    expect(data).toEqual({
      kind: "histogram",
      rows: 7,
      from: 0,
      step: 20,
      counts: [4, 1, 0, 0, 0, 1],
    });
    const small = await ask(page(chart({ form: "histogram", field: "share", steps: 20 })));
    if (small.kind !== "histogram") throw new Error("not a histogram");
    expect(small.step).toBe(0.1);
    expect(small.counts.reduce((a, b) => a + b)).toBe(5);
    // 0.3 is in the step from 0.3, not in the one before.
    expect(small.counts[Math.round((0.3 - small.from) / small.step)]).toBe(1);
  });

  it("draws a line by month, in UTC, and one for each value", async () => {
    const one = await ask(page(chart({ form: "line", field: "seen", every: "month" })));
    expect(one).toMatchObject({
      every: "month",
      lines: [
        {
          points: [
            ["2023-12-01", 1],
            ["2024-01-01", 2],
            ["2024-02-01", 1],
            ["2025-06-01", 1],
          ],
        },
      ],
    });
    const by = await ask(page(chart({ form: "line", field: "day", every: "year", by: "kind" })));
    expect(by.kind === "line" && by.lines[0]).toEqual({
      value: "Park",
      points: [["2024-01-01", 3]],
    });
  });

  it("adds up what is in view only, and says so of the whole layer too", async () => {
    const seen = await ask(page({ ...count, rows: "view" } as DataBlock), { bbox: "1.5,-1,4.5,1" });
    expect(seen).toMatchObject({ value: 3 });
    expect(await ask(page(count), { bbox: "1.5,-1,4.5,1" })).toMatchObject({ value: 7 });
    expect(
      await refusal(ask(page({ ...count, rows: "view" } as DataBlock), { bbox: "1,2,3" })),
    ).toBe("invalid_query");
  });

  const FILTERS: DataBlock[] = [
    { id: "kind", type: "filter", form: "values", layer: LAYER, field: "kind" },
    { id: "tall", type: "filter", form: "values", layer: LAYER, field: "tall" },
    { id: "size", type: "filter", form: "range", layer: LAYER, field: "size" },
    { id: "share", type: "filter", form: "range", layer: LAYER, field: "share" },
    { id: "open", type: "filter", form: "switch", layer: LAYER, field: "open" },
    { id: "day", type: "filter", form: "dates", layer: LAYER, field: "day" },
    { id: "seen", type: "filter", form: "dates", layer: LAYER, field: "seen" },
  ];

  it.each<[Choices, number]>([
    [{ kind: { in: ["Park"] } }, 3],
    [{ kind: { in: ["O'Neill 100%", '"; drop table t'] } }, 2],
    [{ kind: { in: [null, ""] } }, 2],
    [{ kind: { in: [null] } }, 1],
    [{ tall: { in: [5, 7] } }, 3],
    [{ size: { from: 7, to: 20 } }, 3],
    [{ size: { to: 5 } }, 2],
    [{ share: { from: 0.1, to: 0.3 } }, 3],
    [{ open: { on: true } }, 3],
    [{ day: { from: "2024-01-31", to: "2024-02-01" } }, 2],
    [{ seen: { from: "2024-01-31", to: "2024-01-31" } }, 2],
    [{ seen: { to: "2023-12-31" } }, 1],
    [{ kind: { in: ["Park"] }, size: { from: 15 } }, 1],
  ])("shows the same rows on the map and in the total: %j", async (choices, expected) => {
    const design = page(count, ...FILTERS);
    const data = await ask(design, { filters: choose(choices) });
    expect(data).toMatchObject({ value: expected });

    const { rules, unfit } = choiceRules(design, choices, layer);
    expect(unfit).toEqual([]);
    const rule: RowRule =
      rules.length > 1 ? { all: rules as [RowRule, ...RowRule[]] } : (rules[0] as RowRule);
    const made = mapFilterExpression(rule, layer);
    if (!made.ok) throw new Error(made.reason);
    const { filter } = featureFilter(made.expression as FilterSpecification, "filter");
    // As the tiles have them: dates as text in UTC, no nulls, the key as the id.
    const { rows } = await db.execute<Record<string, unknown> & { gid: number }>(sql`
      select gid, kind, size, share, open, day::text as day,
        (seen at time zone 'UTC')::text || '+00' as seen, tall::float8 as tall from places`);
    const shown = rows.filter(({ gid, ...row }) =>
      filter(
        { zoom: 1 } as never,
        {
          type: 1,
          id: gid,
          properties: Object.fromEntries(Object.entries(row).filter(([, v]) => v !== null)),
        } as never,
      ),
    );
    expect(shown).toHaveLength(expected);
  });

  it("doesn't filter a chart or a list by its own choice, but the others", async () => {
    const design = page(chart({}), count);
    const filters = choose({ c: { in: ["Park"] } });
    expect(await ask(design, { filters })).toMatchObject({ rows: 7 });
    expect(await ask(design, { filters, block: "n" })).toMatchObject({ value: 3 });
  });

  it("refuses what the design doesn't offer", async () => {
    const design = page(count, ...FILTERS, chart({ clicks: false }));
    const asked = (choices: unknown) => refusal(ask(design, { filters: JSON.stringify(choices) }));
    expect(await asked({ size: { in: [1] } })).toBe("invalid_filter");
    expect(await asked({ kind: { in: [5] } })).toBe("invalid_filter");
    expect(await asked({ kind: { in: ["a\u0000b"] } })).toBe("invalid_filter");
    expect(await asked({ c: { in: ["Park"] } })).toBe("invalid_filter");
    expect(await asked({ nothing: { on: true } })).toBe("invalid_filter");
    expect(await asked({ day: { from: "2024-02-30x" } })).toBe("invalid_filter");
    expect(await asked({ kind: { like: "%" } })).toBe("invalid_query");
    expect(await asked({ kind: { in: Array(201).fill("a") } })).toBe("invalid_query");
    expect(await refusal(ask(design, { block: "panel" }))).toBe("block_not_found");
    expect(await refusal(ask(page(chart({ field: "gone" }))))).toBe("block_not_usable");
    expect(await refusal(ask(page(chart({ form: "line", field: "kind" }))))).toBe(
      "block_not_usable",
    );
  });

  it("tells no more than the tiles do", async () => {
    const team: TileCaller = {
      kind: "token",
      claims: { sub: "u", teams: ["team"], admin: false },
      expiresAt: new Date(Date.now() + 60_000),
    };
    const closed = { ...layer, visibility: "private" } as CachedLayer;
    const map = { openedLayerIds: new Set<string>() } as unknown as CachedMap;
    expect(await refusal(ask(page(count), { map }, closed))).toBe("block_not_found");
    // Under a row rule: their own rows, also in the ends of a range.
    expect(await ask(page(count), { map, who: team }, closed)).toMatchObject({ value: 3 });
    const range: DataBlock = {
      id: "r",
      type: "filter",
      form: "range",
      layer: LAYER,
      field: "size",
    };
    expect(await ask(page(range), { map, who: team }, closed)).toMatchObject({ min: 10, max: 20 });
  });

  it("counts the rows the map shows, and none where its filter broke", async () => {
    const placed = (filter: unknown) =>
      ({ layers: [{ layerId: LAYER, filter }] }) as unknown as CachedMap;
    const rule = { attr: "size", op: "gt", value: 6 };
    expect(await ask(page(count), { map: placed({ rule, expression: [] }) })).toMatchObject({
      value: 4,
    });
    expect(await refusal(ask(page(count), { map: placed("invalid") }))).toBe("block_not_usable");
  });

  it("keeps an answer for a minute, and no error but slowness", async () => {
    let time = 0;
    totals = createTotalsService(db, { now: () => time });
    expect(await ask(page(count))).toMatchObject({ value: 7 });
    await db.execute(sql`insert into places (gid) values (100)`);
    expect(await ask(page(count))).toMatchObject({ value: 7 });
    // Another revision has answers of its own, at once (rule 4).
    await db.execute(sql`update karta.layers set revision = 2`);
    expect(await ask(page(count))).toMatchObject({ value: 8 });
    await db.execute(sql`update karta.layers set revision = 1`);
    expect(await ask(page(count))).toMatchObject({ value: 7 });
    time = 60_001;
    expect(await ask(page(count))).toMatchObject({ value: 8 });
    await db.execute(sql`delete from places where gid = 100`);

    await db.execute(sql`create view slow as select p.* from places p, pg_sleep(0.3)`);
    totals = createTotalsService(db, { timeoutMs: 50, now: () => time });
    const slow = { ...layer, sourceTable: "slow" } as CachedLayer;
    expect(await refusal(ask(page(count), {}, slow))).toBe("totals_timed_out");
    await db.execute(sql`create or replace view slow as select * from places`);
    expect(await refusal(ask(page(count), {}, slow))).toBe("totals_timed_out");
    time += 60_001;
    expect(await ask(page(count), {}, slow)).toMatchObject({ value: 7 });
    totals = createTotalsService(db);
  });

  it("asks the database for few at once, and refuses past those that wait", async () => {
    await db.execute(sql`create view nap as select p.* from places p, pg_sleep(0.2)`);
    totals = createTotalsService(db, { atOnce: 1, waiting: 1 });
    const nap = { ...layer, sourceTable: "nap" } as CachedLayer;
    const said = await Promise.all(
      [2, 3, 4].map((limit) => refusal(ask(page(chart({ limit })), {}, nap))),
    );
    expect(said.sort()).toEqual(["answered", "answered", "totals_busy"]);
    expect(await refusal(ask(page(chart({ limit: 5 })), {}, nap))).toBe("answered");
    totals = createTotalsService(db);
  });

  it("lets one address neither fill the line nor keep the others waiting (D-223)", async () => {
    totals = createTotalsService(db, { atOnce: 1, waiting: 4 });
    const nap = { ...layer, sourceTable: "nap" } as CachedLayer;
    const ended: string[] = [];
    const from = async (address: string, limit: number) => {
      let said = "";
      const context = { req: { raw: {} } } as Context;
      await rememberAsker(() => address)(context, async () => {
        said = await refusal(ask(page(chart({ limit })), {}, nap));
      });
      ended.push(`${address} ${said}`);
    };
    await Promise.all([
      ...[6, 7, 8, 9].map((limit) => from("greedy", limit)),
      new Promise((r) => setTimeout(r, 50)).then(() => from("visitor", 10)),
    ]);
    expect(ended).toEqual([
      "greedy totals_busy",
      "greedy answered",
      "visitor answered",
      "greedy answered",
      "greedy answered",
    ]);
    totals = createTotalsService(db);
  });
});
