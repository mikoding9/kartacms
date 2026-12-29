/** The recipe check that the server and the panel share (packages/schemas/typescript/src/recipe.ts). */
import { checkRecipe, geometryFamily, type RecipeShape } from "@karta/job-types/recipe";
import { describe, expect, it } from "vitest";

const SCHOOLS = "11111111-1111-4111-8111-111111111111";
const ZONES = "22222222-2222-4222-8222-222222222222";
const layers = new Map<string, RecipeShape | string>([
  [
    SCHOOLS,
    {
      geometryFamily: "point",
      fields: [
        { name: "fid", type: "integer" },
        { name: "name", type: "text" },
        { name: "pupils", type: "integer" },
        { name: "extra", type: "jsonb" },
      ],
    },
  ],
  [
    ZONES,
    {
      geometryFamily: "polygon",
      fields: [
        { name: "fid", type: "integer" },
        { name: "risk", type: "numeric(5,2)" },
      ],
    },
  ],
]);

const check = (steps: unknown[], source = SCHOOLS) =>
  checkRecipe({ version: 1, source, steps }, layers);
const problems = (steps: unknown[]) => check(steps).problems;

describe("checkRecipe", () => {
  it("says what the source and each step give", () => {
    const checked = check([
      { tool: "filter", where: { attr: "pupils", op: "gt", value: 100 } },
      { tool: "buffer", distance: 500 },
      {
        tool: "join",
        layer: ZONES,
        relation: "intersects",
        take: [{ field: "fid", as: "zone" }],
        stats: [
          { op: "count", as: "zones" },
          { op: "avg", field: "risk", as: "mean_risk" },
          { op: "max", field: "risk", as: "worst" },
        ],
      },
      { tool: "dissolve", by: ["zone"], stats: [{ op: "sum", field: "pupils", as: "pupils" }] },
    ]);
    expect(checked.problems).toEqual([]);
    expect(checked.recipe?.steps).toHaveLength(4);
    expect(checked.steps.map((step) => step.geometryFamily)).toEqual([
      "point",
      "point",
      "polygon",
      "polygon",
      "polygon",
    ]);
    // fid is the made layer's own, but may be taken under another name.
    expect(checked.steps[0]?.fields.map((field) => field.name)).toEqual([
      "name",
      "pupils",
      "extra",
    ]);
    expect(checked.steps[3]?.fields.slice(3)).toEqual([
      { name: "zone", type: "integer" },
      { name: "zones", type: "bigint" },
      { name: "mean_risk", type: "double precision" },
      { name: "worst", type: "numeric(5,2)" },
    ]);
    expect(checked.steps[4]?.fields).toEqual([
      { name: "zone", type: "integer" },
      { name: "pupils", type: "double precision" },
    ]);
  });

  it("takes a source without steps", () => {
    expect(check([])).toMatchObject({ problems: [], steps: [{ geometryFamily: "point" }] });
  });

  it.each([
    ["an unknown tool", { tool: "constructor" }, "tool"],
    ["no distance", { tool: "buffer" }, "distance"],
    ["a distance of 0", { tool: "buffer", distance: 0 }, "distance"],
    ["a distance that is too long", { tool: "buffer", distance: 1_000_001 }, "distance"],
    ["an unknown key", { tool: "buffer", distance: 1, sql: "x" }, "sql"],
    ["a filter without a rule", { tool: "filter" }, "where"],
    [
      "a field that isn't there",
      { tool: "filter", where: { attr: "x", op: "is_null" } },
      "where.attr",
    ],
    ["a cut along points", { tool: "clip", layer: SCHOOLS }, "layer"],
    [
      "near without a distance",
      { tool: "select", layer: ZONES, relation: "near", keep: "matching" },
      "distance",
    ],
    [
      "a distance without near",
      { tool: "select", layer: ZONES, relation: "within", distance: 5, keep: "matching" },
      "distance",
    ],
    ["a join of nothing", { tool: "join", layer: ZONES, relation: "within" }, ""],
    [
      "a name that is taken",
      { tool: "join", layer: ZONES, relation: "within", take: [{ field: "risk", as: "NAME" }] },
      "take[0].as",
    ],
    [
      "a name of Karta's own",
      { tool: "join", layer: ZONES, relation: "within", stats: [{ op: "count", as: "Geom" }] },
      "stats[0].as",
    ],
    [
      "a name with a brace",
      { tool: "join", layer: ZONES, relation: "within", stats: [{ op: "count", as: "a{b}" }] },
      "stats[0].as",
    ],
    [
      "a name that is too long in bytes",
      {
        tool: "join",
        layer: ZONES,
        relation: "within",
        stats: [{ op: "count", as: "é".repeat(32) }],
      },
      "stats[0].as",
    ],
    [
      "a sum of text",
      { tool: "dissolve", by: [], stats: [{ op: "sum", field: "name", as: "a" }] },
      "stats[0].field",
    ],
    [
      "a count of a field",
      { tool: "dissolve", by: [], stats: [{ op: "count", field: "name", as: "a" }] },
      "stats[0].field",
    ],
    ["groups of what has no equality", { tool: "dissolve", by: ["extra"] }, "by[0]"],
    ["a group named twice", { tool: "dissolve", by: ["name", "name"] }, "by[1]"],
  ])("refuses %s, and says where", (_, step, path) => {
    expect(problems([step])).toEqual([{ step: 1, path, message: expect.any(String) }]);
  });

  it("tells one thing about a layer that can't be used, and why when it knows", () => {
    const steps = [{ tool: "filter", where: { attr: "gone", op: "is_null" } }];
    expect(checkRecipe({ version: 1, source: "nope", steps }, layers).problems).toEqual([
      { step: 0, path: "source", message: expect.stringContaining("you can't open it") },
    ]);
    const told = new Map(layers).set(ZONES, "It has a row rule.");
    const after = [
      { tool: "join", layer: ZONES, relation: "within", take: [{ field: "risk", as: "risk" }] },
      { tool: "filter", where: { attr: "risk", op: "gt", value: 1 } },
    ];
    expect(checkRecipe({ version: 1, source: SCHOOLS, steps: after }, told).problems).toEqual([
      { step: 1, path: "layer", message: "It has a row rule." },
    ]);
  });

  it("refuses too many steps and layers, and what is no recipe", () => {
    const buffer = { tool: "buffer", distance: 1 };
    expect(problems(Array(11).fill(buffer))).toEqual([
      { step: null, path: "steps", message: expect.stringContaining("10") },
    ]);
    const many = Array.from({ length: 10 }, (_, i) => ({ tool: "clip", layer: `l${i}` }));
    expect(problems(many)[0]).toMatchObject({ step: null, path: "" });
    for (const value of [null, [], "x", {}, { version: 2, source: 1, steps: {} }]) {
      expect(checkRecipe(value, layers).recipe).toBeNull();
    }
  });
});

it("knows the family of a geometry type", () => {
  expect(["Point", "MultiPolygonZ", "LineStringM", "Geometry", null].map(geometryFamily)).toEqual([
    "point",
    "polygon",
    "line",
    null,
    null,
  ]);
});
