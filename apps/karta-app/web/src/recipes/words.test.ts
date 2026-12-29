import type { Recipe, RecipeStep } from "@karta/job-types/recipe";
import { describe, expect, it } from "vitest";
import { BY_ID, DISTRICTS, ELEVATION, FLOODS, LANDCOVER, RECIPE, SCHOOLS } from "./fixtures.ts";
import { describeRecipe, describeStep, distanceText, HIDDEN_LAYER, suggestTitle } from "./words.ts";

const words = { nameOf: (id: string) => BY_ID.get(id)?.title ?? HIDDEN_LAYER };
const of = (...steps: RecipeStep[]): Recipe => ({ version: 1, source: SCHOOLS.id, steps });
const say = (...steps: RecipeStep[]) => describeRecipe(of(...steps), words);

const select = (rest: object) =>
  ({ tool: "select", layer: FLOODS.id, keep: "matching", ...rest }) as RecipeStep;
const join = (rest: object) =>
  ({ tool: "join", layer: DISTRICTS.id, relation: "within", ...rest }) as RecipeStep;
const name = [{ field: "name", as: "district" }];
const count = { op: "count", as: "n" };
const total = { op: "sum", field: "population", as: "p" };
const high = { attr: "risk", op: "eq", value: "high" } as const;
const primary = { attr: "level", op: "eq", value: "primary" } as const;
const hidden = "00000000-0000-4000-8000-000000000001";

describe("a recipe in words (D-253)", () => {
  it.each<[string, RecipeStep]>([
    ["where level is “primary”", { tool: "filter", where: primary }],
    ["cut to Districts", { tool: "clip", layer: DISTRICTS.id }],
    ["cut to Flood zones where risk is “high”", { tool: "clip", layer: FLOODS.id, where: high }],
    ["without the parts inside Flood zones", { tool: "erase", layer: FLOODS.id }],
    ["within 2 km of Flood zones", select({ relation: "near", distance: 2000 })],
    [
      "not within 1.5 km of Flood zones",
      select({ relation: "near", distance: 1500, keep: "others" }),
    ],
    ["that touch Flood zones", select({ relation: "intersects" })],
    ["that don't touch Flood zones", select({ relation: "intersects", keep: "others" })],
    ["inside Flood zones", select({ relation: "within" })],
    ["not inside Flood zones", select({ relation: "within", keep: "others" })],
    ["that contain Flood zones", select({ relation: "contains" })],
    ["that don't contain Flood zones", select({ relation: "contains", keep: "others" })],
    ["with the name of the Districts feature around each", join({ take: name })],
    [
      "with the name of the nearest Districts feature within 500 m of each",
      join({ relation: "near", distance: 500, take: name }),
    ],
    [
      "with the name of the Districts feature touching each",
      join({ relation: "intersects", take: name }),
    ],
    [
      "with the name of the Districts feature inside each",
      join({ relation: "contains", take: name }),
    ],
    ["with the number of Districts features around each", join({ stats: [count] })],
    [
      "with the number of Districts features within 500 m of each",
      join({ relation: "near", distance: 500, stats: [count] }),
    ],
    [
      "with the number of Districts features touching each",
      join({ relation: "intersects", stats: [count] }),
    ],
    [
      "with the number of Districts features inside each",
      join({ relation: "contains", stats: [count] }),
    ],
    [
      "with the total population of the Districts features inside each",
      join({ relation: "contains", stats: [total] }),
    ],
    [
      "with the number of Districts features inside each with their total population and highest population",
      join({ relation: "contains", stats: [count, total, { ...total, op: "max", as: "q" }] }),
    ],
    [
      "with the name and population of the Districts feature around each, and the number of Districts features around each",
      join({ take: [...name, { field: "population", as: "pop" }], stats: [count] }),
    ],
    [
      "with the number of Flood zones features touching each (only Flood zones where risk is “high”)",
      join({ layer: FLOODS.id, relation: "intersects", stats: [count], where: high }),
    ],
    ["merged into one", { tool: "dissolve", by: [] }],
    [
      "merged by level, with the number of features and the total pupils",
      {
        tool: "dissolve",
        by: ["level"],
        stats: [
          { op: "count", as: "n" },
          { op: "sum", field: "pupils", as: "p" },
        ],
      },
    ],
    [
      "with the average and highest value of Elevation in each",
      {
        tool: "zonal",
        layer: ELEVATION.id,
        measure: "value",
        stats: [
          { op: "mean", as: "a" },
          { op: "max", as: "b" },
        ],
      },
    ],
    [
      "with the average steepness in degrees of Elevation in each",
      {
        tool: "zonal",
        layer: ELEVATION.id,
        measure: "slope_degree",
        stats: [{ op: "mean", as: "a" }],
      },
    ],
    [
      "through the tool “available-land” with Land cover",
      { tool: "custom", name: "available-land", inputs: { landcover: LANDCOVER.id }, params: {} },
    ],
  ])("says: Schools %s", (text, step) => {
    expect(say(step)).toBe(`Schools ${text}`);
  });

  it("turns a raster into areas and lines", () => {
    const raster = (...steps: RecipeStep[]) =>
      describeRecipe({ version: 1, source: ELEVATION.id, steps }, words);
    const areas = { tool: "contours" as const, levels: [10], as: "areas" as const };
    expect(raster({ tool: "slope", unit: "degree" }, areas)).toBe(
      "The steepness of Elevation in degrees, then as areas split at 10",
    );
    expect(raster({ tool: "contours", interval: 100, as: "lines" })).toBe(
      "Elevation as lines every 100",
    );
    expect(raster({ ...areas, levels: [1, 2, 3, 4, 5, 6000] })).toBe(
      "Elevation as areas split at 6 values from 1 to 6,000",
    );
  });

  it("puts the area around the source first", () => {
    const buffer = { tool: "buffer", distance: 500 } as const;
    expect(say(buffer)).toBe("The area within 500 m of Schools");
    expect(say({ tool: "filter", where: primary }, buffer)).toBe(
      "Schools where level is “primary”, then the area within 500 m of each",
    );
  });

  it("goes through several steps in their order", () => {
    expect(say()).toBe("A copy of Schools");
    expect(describeRecipe(RECIPE, words)).toBe(
      "Schools within 2 km of Flood zones, then with the name of the Districts feature around each",
    );
    expect(
      say(
        { tool: "buffer", distance: 500 },
        { tool: "clip", layer: DISTRICTS.id },
        select({ relation: "intersects" }),
        join({ take: name }),
        { tool: "dissolve", by: ["district"] },
      ),
    ).toBe(
      "The area within 500 m of Schools, then cut to Districts, then only those that touch Flood zones, then with the name of the Districts feature around each, then merged by district",
    );
  });

  it("tells nothing of a hidden source's condition", () => {
    const filter = { tool: "filter", where: { all: [] } } as unknown as RecipeStep;
    const recipe = { ...of(filter), source: hidden };
    expect(describeRecipe(recipe, words)).toBe("A layer you can't open that match a condition");
    expect(describeStep(filter, hidden, words)).toBe("Only those that match a condition");
  });

  it("never names a layer that can't be opened", () => {
    expect(say({ tool: "clip", layer: hidden })).toBe("Schools cut to a layer you can't open");
    expect(say(join({ layer: hidden, take: name }))).toBe(
      "Schools with the name of the feature around each, from a layer you can't open",
    );
    expect(say(join({ layer: hidden, stats: [count] }))).toBe(
      "Schools with the number of features around each, from a layer you can't open",
    );
  });

  it("says a step alone, as an item of a list", () => {
    const alone = (step: RecipeStep) => describeStep(step, SCHOOLS.id, words);
    expect(alone(select({ relation: "near", distance: 2000 }))).toBe(
      "Only those within 2 km of Flood zones",
    );
    expect(alone(join({ take: name }))).toBe("Add the name of the Districts feature around each");
    expect(alone({ tool: "buffer", distance: 500 })).toBe("The area within 500 m of each");
  });

  it("writes a distance the short way", () => {
    expect([999, 1000, 2500, 0.5].map(distanceText)).toEqual(["999 m", "1 km", "2.5 km", "0.5 m"]);
  });
});

describe("a title from a recipe", () => {
  const title = (...steps: RecipeStep[]) => suggestTitle(of(...steps), words);
  const near = select({ relation: "near", distance: 2000 });

  it("is the source and the step that says most, wherever it stands", () => {
    expect(suggestTitle(RECIPE, words)).toBe("Schools within 2 km of Flood zones");
    const filter = { tool: "filter", where: primary } as const;
    const clip = { tool: "clip", layer: DISTRICTS.id } as const;
    expect(title(join({ take: name }), filter, clip, near)).toBe(
      "Schools within 2 km of Flood zones",
    );
    expect(title(filter, clip)).toBe("Schools cut to Districts");
    expect(title(filter, { tool: "buffer", distance: 500 })).toBe(
      "The area within 500 m of Schools",
    );
    expect(title()).toBe("A copy of Schools");
  });

  it("says that areas are by steepness, and names a tool", () => {
    const steps: RecipeStep[] = [
      { tool: "slope", unit: "percent" },
      { tool: "contours", levels: [10], as: "areas" },
    ];
    expect(suggestTitle({ version: 1, source: ELEVATION.id, steps }, words)).toBe(
      "Steepness of Elevation as areas split at 10",
    );
    const tool: RecipeStep = { tool: "custom", name: "land", inputs: {}, params: {} };
    expect(suggestTitle(of(near, tool), { ...words, toolTitle: () => "Available land" })).toBe(
      "Available land: Schools",
    );
  });

  it("fits what the server takes, whatever the layers are called", () => {
    const called = (nameOf: () => string, ...steps: RecipeStep[]) =>
      suggestTitle(of(...steps), { nameOf });
    for (const name of ["x".repeat(300), `${"x".repeat(192)}${"😀".repeat(20)}`]) {
      for (const steps of [[], [near], [near, join({ take: [] })]]) {
        const suggested = called(() => name, ...steps);
        expect(suggested.length).toBeLessThanOrEqual(200);
        // It throws for half a character.
        expect(() => encodeURIComponent(suggested)).not.toThrow();
      }
    }
  });

  it("says less when it is too long", () => {
    const where = { attr: "risk", op: "eq", value: "x".repeat(60) } as const;
    expect(title({ tool: "clip", layer: FLOODS.id, where })).toBe("Schools cut to Flood zones");
    expect(title({ tool: "filter", where })).toBe("Schools, filtered");
    expect(title(join({ relation: "near", distance: 500, take: name }))).toBe(
      "Schools with values from Districts",
    );
    const long = { nameOf: () => "x".repeat(79) };
    expect(suggestTitle(RECIPE, long)).toBe(`X${"x".repeat(78)} (made)`);
  });
});
