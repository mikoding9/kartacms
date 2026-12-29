/**
 * A recipe as a file (D-257): recipes/recipe_file.schema.json. In it the layers have names in
 * place of their ids, so that it can be opened in another Karta, where somebody chooses a
 * layer for each. Pure: the panel writes and reads them, and the server never sees one.
 */
import { isRecord, utf8Length } from "./json.ts";
import {
  checkRecipe,
  type GeometryFamily,
  RECIPE_LIMITS,
  type Recipe,
  type RecipeProblem,
  type RecipeShape,
  type RecipeStep,
  recipeLayers,
} from "./recipe.ts";
import { type RuleAttribute, ruleFields } from "./row-rule.ts";
import { fieldParam, type ToolManifest } from "./tool.ts";

export const RECIPE_FILE_BYTES = 1_048_576;

export interface RecipeFileLayer {
  /** Stands for the layer's id in the recipe. */
  name: string;
  title: string;
  kind: "vector" | "raster";
  geometryFamily: GeometryFamily;
  /** Those that the recipe names, no others. */
  fields: RuleAttribute[];
}

export interface RecipeFile {
  format: "karta-recipe";
  version: 1;
  title: string;
  /** With the names of `layers` for their ids. */
  recipe: Recipe;
  layers: RecipeFileLayer[];
  /** The custom tools it was made with. */
  tools: { name: string; version: string }[];
}

/** The recipe with other ids for its layers. */
function withLayers(recipe: Recipe, idOf: (layer: string) => string): Recipe {
  const steps = recipe.steps.map((step): RecipeStep => {
    if (step.tool === "custom") {
      const inputs = Object.entries(step.inputs).map(([name, id]) => [name, idOf(id)]);
      return { ...step, inputs: Object.fromEntries(inputs) };
    }
    return "layer" in step ? { ...step, layer: idOf(step.layer) } : step;
  });
  return { ...recipe, source: idOf(recipe.source), steps };
}

/** The fields that a valid recipe names of each of its layers, by the layer's id. */
export function namedFields(
  recipe: Recipe,
  tools?: ReadonlyMap<string, ToolManifest | string>,
): Map<string, Set<string>> {
  const named = new Map(recipeLayers(recipe).map((id) => [id, new Set<string>()]));
  // Whose fields the features still have, apart from those that the steps made.
  let from: string | undefined = recipe.source;
  let made = new Set<string>();
  const read = (field: string) => {
    if (from !== undefined && !made.has(field)) named.get(from)?.add(field);
  };
  for (const step of recipe.steps) {
    if ("layer" in step) {
      const other = named.get(step.layer);
      if ("where" in step && step.where)
        for (const name of ruleFields(step.where)) other?.add(name);
      if (step.tool === "join") {
        for (const { field } of step.take ?? []) other?.add(field);
        for (const { field } of step.stats ?? []) if (field !== undefined) other?.add(field);
        for (const { as } of [...(step.take ?? []), ...(step.stats ?? [])]) made.add(as);
      }
      if (step.tool === "zonal") for (const { as } of step.stats) made.add(as);
    } else if (step.tool === "filter") ruleFields(step.where).forEach(read);
    else if (step.tool === "dissolve") {
      step.by.forEach(read);
      for (const { field } of step.stats ?? []) if (field !== undefined) read(field);
      from = undefined;
    } else if (step.tool === "contours") from = undefined;
    else if (step.tool === "custom") {
      const manifest = tools?.get(step.name);
      // Without the manifest nobody knows which settings are fields.
      if (typeof manifest !== "object") {
        from = undefined;
        continue;
      }
      const first = manifest.inputs[0]?.name;
      for (const [key, param] of Object.entries(manifest.params.properties)) {
        const input = fieldParam(param)?.input;
        const value = Object.hasOwn(step.params, key) ? step.params[key] : param.default;
        for (const field of Array.isArray(value) ? value : [value]) {
          if (input === undefined || typeof field !== "string") continue;
          if (input === first) read(field);
          else named.get(step.inputs[input] ?? "")?.add(field);
        }
      }
      const { keepsFieldsOf: kept, fields } = manifest.output;
      if (kept !== first || kept === undefined) {
        from = kept === undefined ? undefined : step.inputs[kept];
        made = new Set();
      }
      for (const { name } of fields) made.add(name);
    }
  }
  return named;
}

/**
 * The file of a valid recipe. `layers` has every layer of it, by id; `tools` the manifests of
 * the tools it uses.
 */
export function writeRecipeFile(
  title: string,
  recipe: Recipe,
  layers: ReadonlyMap<string, { title: string; shape: RecipeShape }>,
  tools?: ReadonlyMap<string, ToolManifest | string>,
): RecipeFile {
  const named = namedFields(recipe, tools);
  const names = new Map(recipeLayers(recipe).map((id, i) => [id, `layer${i + 1}`]));
  const toolNames = recipe.steps.flatMap((step) => (step.tool === "custom" ? [step.name] : []));
  return {
    format: "karta-recipe",
    version: 1,
    title,
    recipe: withLayers(recipe, (id) => names.get(id) as string),
    layers: [...names].map(([id, name]) => {
      const layer = layers.get(id);
      if (!layer) throw new Error("A layer of the recipe is missing.");
      const { kind, geometryFamily, fields } = layer.shape;
      return {
        name,
        title: layer.title,
        kind,
        geometryFamily,
        fields: fields
          .filter((field) => named.get(id)?.has(field.name))
          .map((field) => ({ name: field.name, type: field.type })),
      };
    }),
    tools: [...new Set(toolNames)].flatMap((name) => {
      const manifest = tools?.get(name);
      return typeof manifest === "object" ? [{ name, version: manifest.version }] : [];
    }),
  };
}

/** The recipe of a file with the chosen layers in it, by their names; not chosen: "". */
export const recipeFromFile = (file: RecipeFile, chosen: ReadonlyMap<string, string>): Recipe =>
  withLayers(file.recipe, (name) => chosen.get(name) ?? "");

/** Why a layer can't stand for one of the file; null when it can. */
export function layerMisfit(wanted: RecipeFileLayer, layer: RecipeShape): string | null {
  if (wanted.kind !== layer.kind) {
    return wanted.kind === "raster"
      ? "Choose a raster layer."
      : "Choose a layer with points, lines or areas.";
  }
  const missing = wanted.fields
    .filter(({ name }) => !layer.fields.some((field) => field.name === name))
    .map(({ name }) => `“${name}”`);
  if (missing.length === 0) return null;
  return `This layer has no field ${missing.join(", ")}.`;
}

const NAME = /^[a-z][a-z0-9_]{0,62}$/;
const isText = (value: unknown, most: number): value is string =>
  typeof value === "string" && value.trim() !== "" && value.length <= most;
const hasOnly = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key));

function isLayer(value: unknown): value is RecipeFileLayer {
  return (
    isRecord(value) &&
    hasOnly(value, ["name", "title", "kind", "geometryFamily", "fields"]) &&
    isText(value.name, 63) &&
    NAME.test(value.name) &&
    isText(value.title, 1000) &&
    (value.kind === "vector" || value.kind === "raster") &&
    [null, "point", "line", "polygon"].includes(value.geometryFamily as GeometryFamily) &&
    Array.isArray(value.fields) &&
    value.fields.length <= 1000 &&
    value.fields.every(
      (field: unknown) =>
        isRecord(field) &&
        hasOnly(field, ["name", "type"]) &&
        isText(field.name, 63) &&
        isText(field.type, 200),
    )
  );
}

const isTool = (value: unknown) =>
  isRecord(value) &&
  hasOnly(value, ["name", "version"]) &&
  isText(value.name, 63) &&
  isText(value.version, 64);

/** Stands for every tool: whether one is installed is for the check with the real layers. */
const TOOL_LATER = "later";

/**
 * Reads a file that somebody opened, and trusts nothing in it: `problem` says what is wrong.
 * The recipe in it fits the layers that the file describes. Whether it fits the ones that are
 * chosen for them, and whether its tools are here, `checkRecipe` says after `recipeFromFile`.
 */
export function readRecipeFile(
  text: string,
): { file: RecipeFile; problem: null } | { file: null; problem: string } {
  const no = (problem: string) => ({ file: null, problem });
  if (text.length > RECIPE_FILE_BYTES || utf8Length(text) > RECIPE_FILE_BYTES) {
    return no("This file is too large. A recipe file has at most 1 MB.");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return no("This is not a recipe file.");
  }
  if (!isRecord(value) || value.format !== "karta-recipe") return no("This is not a recipe file.");
  if (value.version !== 1) return no("This file is from another version of Karta.");
  const { title, recipe, layers, tools } = value;
  if (
    !hasOnly(value, ["format", "version", "title", "recipe", "layers", "tools"]) ||
    !isText(title, 1000) ||
    !Array.isArray(layers) ||
    layers.length > RECIPE_LIMITS.sources ||
    !layers.every(isLayer) ||
    !Array.isArray(tools) ||
    tools.length > RECIPE_LIMITS.steps ||
    !tools.every(isTool)
  ) {
    return no("This recipe file is damaged: a part of it is missing or isn't what it should be.");
  }
  const shapes = new Map(
    layers.map(({ name, kind, geometryFamily, fields }) => [
      name,
      { kind, geometryFamily, fields },
    ]),
  );
  const used = recipeLayers(recipe);
  if (
    shapes.size < layers.length ||
    shapes.size !== used.length ||
    used.some((name) => !shapes.has(name))
  ) {
    return no("This recipe file is damaged: its layers and its steps don't belong together.");
  }
  const names = isRecord(recipe) && Array.isArray(recipe.steps) ? recipe.steps : [];
  const later = new Map(
    names.flatMap((step) =>
      isRecord(step) && step.tool === "custom" && typeof step.name === "string"
        ? [[step.name, TOOL_LATER] as const]
        : [],
    ),
  );
  const wrong = checkRecipe(recipe, shapes, later).problems.find(
    ({ message }: RecipeProblem) => message !== TOOL_LATER,
  );
  if (wrong) {
    const where = wrong.step ? `Step ${wrong.step}: ` : "";
    // It may have a name from the file in it, of any length.
    return no(`The recipe in this file has a mistake. ${where}${wrong.message}`.slice(0, 400));
  }
  return { file: value as unknown as RecipeFile, problem: null };
}
