/** Recipes as files (D-262). Only the panel uses them; the tests are beside those of the check. */
import { readFileSync } from "node:fs";
import type { Recipe, RecipeShape } from "@karta/job-types/recipe";
import {
  layerMisfit,
  type RecipeFile,
  readRecipeFile,
  recipeFromFile,
  writeRecipeFile,
} from "@karta/job-types/recipe-file";
import type { ToolManifest } from "@karta/job-types/tool";
import { describe, expect, it } from "vitest";

const { tools: manifests }: { tools: Record<string, ToolManifest> } = JSON.parse(
  readFileSync(
    new URL(
      "../../../../../packages/schemas/recipes/fixtures/raster_and_tools.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const tools = new Map(Object.entries(manifests));

const vector = (
  geometryFamily: RecipeShape["geometryFamily"],
  ...names: string[]
): RecipeShape => ({
  kind: "vector",
  geometryFamily,
  fields: names.map((name) => ({ name, type: "text" })),
});
const raster: RecipeShape = { kind: "raster", geometryFamily: null, fields: [] };
const layers = new Map([
  ["id-regions", { title: "Regions", shape: vector("polygon", "iso", "kind", "group", "unused") }],
  ["id-roads", { title: "Roads", shape: vector("line", "class", "name", "length", "unused") }],
  ["id-parks", { title: "Parks", shape: vector("polygon", "type", "owner", "unused") }],
  ["id-land", { title: "Land cover", shape: raster }],
]);

const recipe: Recipe = {
  version: 1,
  source: "id-regions",
  steps: [
    { tool: "filter", where: { any: [{ attr: "kind", op: "eq", value: "land" }] } },
    {
      tool: "join",
      layer: "id-roads",
      relation: "intersects",
      where: { not: { attr: "class", op: "is_null" } },
      take: [{ field: "name", as: "road" }],
      stats: [
        { op: "max", field: "length", as: "longest" },
        { op: "count", as: "n" },
      ],
    },
    { tool: "zonal", layer: "id-land", measure: "value", stats: [{ op: "mean", as: "cover" }] },
    { tool: "filter", where: { attr: "road", op: "not_null" } },
    {
      tool: "custom",
      name: "land",
      inputs: { landcover: "id-land", excluded: "id-parks" },
      params: { region_field: "iso", class_fields: ["owner"] },
    },
    {
      tool: "dissolve",
      by: ["group", "mw_max"],
      stats: [{ op: "min", field: "longest", as: "unused" }],
    },
    { tool: "filter", where: { attr: "unused", op: "not_null" } },
  ],
};
const write = () => writeRecipeFile("Land", recipe, layers, tools);
const layerOf = (file: RecipeFile, n: number) => {
  const layer = file.layers[n];
  if (!layer) throw new Error(`There is no layer ${n}.`);
  return layer;
};
const read = (file: unknown) => readRecipeFile(JSON.stringify(file));

describe("writeRecipeFile", () => {
  it("has names for the layers, and only the fields that the recipe names", () => {
    const file = write();
    expect(JSON.stringify(file)).not.toContain("id-");
    expect(
      file.layers.map(({ name, title, fields }) => [name, title, fields.map((f) => f.name)]),
    ).toEqual([
      ["layer1", "Regions", ["iso", "kind", "group"]],
      ["layer2", "Roads", ["class", "name", "length"]],
      ["layer3", "Land cover", []],
      ["layer4", "Parks", ["owner"]],
    ]);
    expect(file.tools).toEqual([{ name: "land", version: "1.0.0" }]);
    expect(file.recipe.steps[4]).toMatchObject({
      inputs: { landcover: "layer3", excluded: "layer4" },
    });
  });

  it("takes a field that a tool keeps from another layer for that layer's", () => {
    const file = writeRecipeFile(
      "Parts",
      {
        version: 1,
        source: "id-roads",
        steps: [
          {
            tool: "custom",
            name: "parts",
            inputs: { parks: "id-parks" },
            params: { when: "type" },
          },
          { tool: "filter", where: { attr: "owner", op: "not_null" } },
          { tool: "filter", where: { attr: "note", op: "not_null" } },
        ],
      },
      layers,
      tools,
    );
    expect(file.layers.map(({ fields }) => fields.map((f) => f.name))).toEqual([
      [],
      ["type", "owner"],
    ]);
  });
});

describe("readRecipeFile", () => {
  it("reads what was written, and gives the recipe with other layers", () => {
    const { file } = read(write());
    expect(file).toEqual(write());
    const chosen = new Map([
      ["layer1", "id-regions"],
      ["layer2", "id-roads"],
      ["layer3", "id-land"],
      ["layer4", "id-parks"],
    ]);
    expect(recipeFromFile(file as RecipeFile, chosen)).toEqual(recipe);
    expect(recipeFromFile(file as RecipeFile, new Map()).source).toBe("");
  });

  const changed = (change: (file: RecipeFile) => unknown) => {
    const file = write();
    change(file);
    return file;
  };
  it.each<[string, unknown, string]>([
    ["another file", { type: "FeatureCollection" }, "not a recipe file"],
    ["a list", [], "not a recipe file"],
    ["a later version", { ...write(), version: 2 }, "another version"],
    ["something unknown", { ...write(), sql: "x" }, "damaged"],
    ["no layers", { ...write(), layers: undefined }, "damaged"],
    ["no recipe", { ...write(), recipe: null }, "damaged"],
    ["a layer that isn't described", changed((f) => f.layers.pop()), "damaged"],
    [
      "a layer described twice",
      changed((f) => f.layers.push({ ...layerOf(write(), 0) })),
      "damaged",
    ],
    [
      "a layer that nothing uses",
      changed((f) => f.layers.push({ ...layerOf(write(), 0), name: "other" })),
      "damaged",
    ],
    ["a name that is no name", changed((f) => (layerOf(f, 0).name = "__proto__")), "damaged"],
    ["a field that isn't described", changed((f) => (layerOf(f, 0).fields = [])), "Step 1: "],
    [
      "a step that isn't one",
      changed((f) => f.recipe.steps.push({ tool: "sql" } as never)),
      "Step 8",
    ],
  ])("refuses %s", (_, file, problem) => {
    expect(read(file)).toEqual({ file: null, problem: expect.stringContaining(problem) });
  });

  it("refuses what is no JSON, and what is too large, and keeps its answers short", () => {
    expect(readRecipeFile("{").problem).toContain("not a recipe file");
    expect(readRecipeFile(`"${"é".repeat(600_000)}"`).problem).toContain("1 MB");
    expect(readRecipeFile("[".repeat(1_000_000)).file).toBeNull();
    const long = changed((f) => {
      f.recipe.steps[0] = { tool: "dissolve", by: ["x".repeat(900_000)] };
    });
    expect(read(long).problem?.length).toBeLessThan(500);
  });
});

it("says why a layer can't stand for one of the file", () => {
  expect(layerMisfit(layerOf(write(), 0), vector("polygon", "iso", "kind", "group"))).toBeNull();
  expect(layerMisfit(layerOf(write(), 0), vector("polygon", "iso"))).toContain("“kind”, “group”");
  expect(layerMisfit(layerOf(write(), 0), raster)).toContain("points, lines or areas");
  expect(layerMisfit(layerOf(write(), 2), vector("point"))).toContain("raster");
});
