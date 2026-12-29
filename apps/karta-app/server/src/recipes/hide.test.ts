import type { Recipe } from "@karta/job-types/recipe";
import { describe, expect, it } from "vitest";
import { hideLayers } from "./hide.js";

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
});
