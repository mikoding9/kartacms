import type { Recipe } from "@karta/job-types/recipe";
import { describe, expect, it } from "vitest";
import { hideLayers, shownTools } from "./hide.js";

const recipe = (...steps: Recipe["steps"]): Recipe => ({ version: 1, source: "main", steps });
const where = (attr: string) => ({ attr, op: "gt" as const, value: 4711 });
const EMPTY = { all: [] };

describe("hideLayers", () => {
  it("leaves a recipe alone whose layers can all be opened", () => {
    const whole = recipe({ tool: "filter", where: where("height") });
    expect(hideLayers(whole, new Map())).toBe(whole);
  });

  it("hides what later steps read from a hidden layer's fields, and nothing else", () => {
    const seen = hideLayers(
      recipe(
        {
          tool: "join",
          layer: "other",
          relation: "intersects",
          where: where("secret_filter"),
          take: [
            { field: "secret_a", as: "secret_a" },
            { field: "secret_b", as: "nice" },
          ],
          stats: [
            { op: "max", field: "secret_c", as: "most" },
            { op: "count", as: "n" },
          ],
        },
        { tool: "filter", where: { any: [where("own"), { not: where("nice") }] } },
        { tool: "filter", where: where("own") },
        {
          tool: "dissolve",
          by: ["own", "secret_a", "nice"],
          stats: [
            { op: "min", field: "secret_a", as: "least" },
            { op: "sum", field: "own", as: "total" },
          ],
        },
        { tool: "filter", where: where("least") },
        { tool: "filter", where: where("total") },
      ),
      new Map([["other", "shown"]]),
    );
    expect(JSON.stringify(seen)).not.toContain("secret");
    expect(seen.source).toBe("main");
    expect(seen.steps).toEqual([
      {
        tool: "join",
        layer: "shown",
        relation: "intersects",
        take: [
          { field: "Hidden field 1", as: "Hidden field 1" },
          { field: "nice", as: "nice" },
        ],
        stats: [
          { op: "max", field: "most", as: "most" },
          { op: "count", as: "n" },
        ],
      },
      { tool: "filter", where: EMPTY },
      { tool: "filter", where: where("own") },
      {
        tool: "dissolve",
        by: ["own", "Hidden field 1", "nice"],
        stats: [
          { op: "min", field: "Hidden field 1", as: "least" },
          { op: "sum", field: "own", as: "total" },
        ],
      },
      { tool: "filter", where: EMPTY },
      { tool: "filter", where: where("total") },
    ]);
  });

  it("hides the fields of a hidden source, and not those of a layer that can be opened", () => {
    const seen = hideLayers(
      recipe(
        { tool: "filter", where: where("secret_a") },
        {
          tool: "join",
          layer: "other",
          relation: "near",
          distance: 5,
          where: where("open"),
          take: [{ field: "open", as: "open" }],
        },
        { tool: "filter", where: where("open") },
        {
          tool: "filter",
          where: {
            op: "intersects",
            geometry: { type: "Polygon", coordinates: [] },
          } as unknown as ReturnType<typeof where>,
        },
        {
          tool: "dissolve",
          by: ["secret_a", "open"],
          stats: [{ op: "avg", field: "secret_b", as: "secret_b" }],
        },
      ),
      new Map([["main", "shown"]]),
    );
    expect(JSON.stringify(seen)).not.toContain("secret");
    expect(seen.steps).toEqual([
      { tool: "filter", where: EMPTY },
      {
        tool: "join",
        layer: "other",
        relation: "near",
        distance: 5,
        where: where("open"),
        take: [{ field: "open", as: "open" }],
      },
      { tool: "filter", where: where("open") },
      { tool: "filter", where: EMPTY },
      {
        tool: "dissolve",
        by: ["Hidden field 1", "open"],
        stats: [{ op: "avg", field: "Hidden field 2", as: "Hidden field 2" }],
      },
    ]);
  });

  it("hides which values a hidden raster is asked for, and keeps Karta's own names", () => {
    const steps: Recipe["steps"] = [
      { tool: "slope", unit: "percent" },
      { tool: "contours", levels: [4711], as: "areas" },
      { tool: "filter", where: where("level_max") },
      {
        tool: "zonal",
        layer: "other",
        measure: "value",
        stats: [{ op: "mean", as: "height" }],
      },
      { tool: "filter", where: where("height") },
    ];
    expect(hideLayers(recipe(...steps), new Map([["main", "shown"]])).steps).toEqual([
      steps[0],
      { tool: "contours", as: "areas" },
      { tool: "filter", where: EMPTY },
      steps[3],
      steps[4],
    ]);
    expect(hideLayers(recipe(...steps), new Map([["other", "shown"]])).steps).toEqual([
      steps[0],
      steps[1],
      steps[2],
      { ...steps[3], layer: "shown" },
      { tool: "filter", where: EMPTY },
    ]);
  });

  it("hides the settings of a tool that reads a hidden layer, and all fields after it", () => {
    const tool = {
      tool: "custom" as const,
      name: "land",
      inputs: { cover: "other", roads: "open" },
      params: { field: "secret_a" },
    };
    const after = { tool: "filter" as const, where: where("secret_b") };
    const cases: [Recipe["steps"], string][] = [
      [[tool, after], "other"],
      [[tool, after], "main"],
      [
        [
          {
            tool: "join" as const,
            layer: "far",
            relation: "within" as const,
            take: [{ field: "secret_a", as: "secret_a" }],
          },
          tool,
          after,
        ],
        "far",
      ],
    ];
    for (const [steps, hidden] of cases) {
      const seen = hideLayers(recipe(...steps), new Map([[hidden, "shown"]]));
      expect(JSON.stringify(seen)).not.toContain("secret");
      expect(seen.steps.at(-2)).toMatchObject({ name: "land", params: {} });
      expect(seen.steps.at(-1)).toEqual({ tool: "filter", where: EMPTY });
    }
    // Another layer, read only after it.
    const clip = { tool: "clip" as const, layer: "late" };
    expect(hideLayers(recipe(tool, clip), new Map([["late", "shown"]])).steps[0]).toBe(tool);
  });
});

it("leaves out what a tool reported from those who may not see it", () => {
  const lastRun = {
    tools: [
      {
        step: 1,
        name: "land",
        version: "1.0.0",
        image: null,
        manifest_hash: "h",
        params: { field: "secret" },
        inputs: { cover: "other", roads: null },
        used: { secret: 1 },
        notes: ["secret"],
      },
    ],
  };
  expect(shownTools(lastRun, new Map(), true)).toMatchObject([
    { manifestHash: "h", params: { field: "secret" }, used: { secret: 1 }, notes: ["secret"] },
  ]);
  const seen = shownTools(lastRun, new Map([["other", "shown"]]), false);
  expect(JSON.stringify(seen)).not.toContain("secret");
  expect(seen[0]?.inputs).toEqual({ cover: "shown", roads: null });
  expect(shownTools(null, new Map(), true)).toEqual([]);
});
