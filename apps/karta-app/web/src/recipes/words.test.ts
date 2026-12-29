import type { Recipe, RecipeStep } from "@karta/job-types/recipe";
import { describe, expect, it } from "vitest";
import { BY_ID, DISTRICTS, FLOODS, RECIPE, SCHOOLS } from "./fixtures.ts";
import { describeRecipe, describeStep, distanceText, suggestTitle } from "./words.ts";

const words = { nameOf: (id: string) => BY_ID.get(id)?.title ?? "a layer you can't open" };
const of = (...steps: RecipeStep[]): Recipe => ({ version: 1, source: SCHOOLS.id, steps });
const say = (...steps: RecipeStep[]) => describeRecipe(of(...steps), words);
const primary = { attr: "level", op: "eq", value: "primary" } as const;

describe("a recipe in words (D-253)", () => {
  it("is one sentence, in the order of the steps", () => {
    expect(describeRecipe(RECIPE, words)).toBe(
      "Schools within 2 km of Flood zones, then with name from Districts around each",
    );
    expect(say()).toBe("A copy of Schools");
  });

  it.each<[RecipeStep, string]>([
    [{ tool: "filter", where: primary }, "Schools where level is “primary”"],
    [{ tool: "buffer", distance: 500 }, "Schools with the area up to 500 m around each"],
    [{ tool: "clip", layer: DISTRICTS.id }, "Schools cut to Districts"],
    [{ tool: "erase", layer: FLOODS.id }, "Schools without the parts inside Flood zones"],
    [
      { tool: "select", layer: FLOODS.id, relation: "near", distance: 1500, keep: "others" },
      "Schools not within 1.5 km of Flood zones",
    ],
    [
      { tool: "select", layer: FLOODS.id, relation: "intersects", keep: "others" },
      "Schools that don't touch Flood zones",
    ],
    [
      {
        tool: "join",
        layer: FLOODS.id,
        relation: "near",
        distance: 100,
        stats: [{ op: "count", as: "floods" }],
      },
      "Schools with a count of Flood zones within 100 m",
    ],
    [{ tool: "dissolve", by: [] }, "Schools merged into one"],
    [
      { tool: "dissolve", by: ["level"], stats: [{ op: "sum", field: "pupils", as: "p" }] },
      "Schools merged by level, with the sum of pupils",
    ],
  ])("says %j", (step, text) => {
    expect(say(step)).toBe(text);
  });

  it("says which features of the other layer count", () => {
    const where = { attr: "risk", op: "eq", value: "high" } as const;
    expect(say({ tool: "clip", layer: FLOODS.id, where })).toBe(
      "Schools cut to Flood zones (only where risk is “high”)",
    );
  });

  it("never names a layer that can't be opened", () => {
    expect(say({ tool: "clip", layer: "00000000-0000-4000-8000-000000000001" })).toBe(
      "Schools cut to a layer you can't open",
    );
  });

  it("says a step alone, as an item of a list", () => {
    const [near, join] = RECIPE.steps;
    if (!near || !join) throw new Error("two steps");
    expect(describeStep(near, SCHOOLS.id, words)).toBe("Only those within 2 km of Flood zones");
    expect(describeStep(join, SCHOOLS.id, words)).toBe("Add name from Districts around each");
  });

  it("writes a distance the short way", () => {
    expect([999, 1000, 2500, 0.5].map(distanceText)).toEqual(["999 m", "1 km", "2.5 km", "0.5 m"]);
  });
});

describe("a title from a recipe", () => {
  it("is the sentence while that is short", () => {
    expect(suggestTitle(RECIPE, words)).toBe(describeRecipe(RECIPE, words));
  });

  it("leaves out the last steps when it is long", () => {
    const steps = [...RECIPE.steps, { tool: "clip", layer: DISTRICTS.id } as const];
    const title = suggestTitle(of(...steps, ...steps), words);
    expect(title.length).toBeLessThanOrEqual(80);
    expect(title).toMatch(/^Schools within 2 km of Flood zones/);
  });

  it("is the source's name when nothing else fits", () => {
    const long = { nameOf: () => "x".repeat(79) };
    expect(suggestTitle(RECIPE, long)).toBe(`${"x".repeat(79)} (made)`);
  });
});
