/** How a layer is made from other layers (D-253): recipes/recipe.schema.json. */
import {
  type AttributeKind,
  attributeKind,
  type RowRule,
  type RuleAttribute,
  validateRowRule,
} from "./row-rule.ts";

export type RecipeRelation = "intersects" | "within" | "contains" | "near";
export type RecipeStatOp = "count" | "sum" | "avg" | "min" | "max";

export type RecipeMeasure = "value" | "slope_degree" | "slope_percent";
export interface RecipeRasterStat {
  op: "mean" | "min" | "max" | "sum";
  as: string;
}

export interface RecipeTake {
  field: string;
  as: string;
}
export interface RecipeStat {
  op: RecipeStatOp;
  /** Every operation but count needs one. */
  field?: string;
  as: string;
}
interface OtherLayer {
  layer: string;
  where?: RowRule;
}
interface Related extends OtherLayer {
  relation: RecipeRelation;
  /** Metres; for near only. */
  distance?: number;
}

export type RecipeStep =
  | { tool: "filter"; where: RowRule }
  | { tool: "buffer"; distance: number }
  | ({ tool: "clip" } & OtherLayer)
  | ({ tool: "erase" } & OtherLayer)
  | ({ tool: "select"; keep: "matching" | "others" } & Related)
  | ({ tool: "join"; take?: RecipeTake[]; stats?: RecipeStat[] } & Related)
  | { tool: "dissolve"; by: string[]; stats?: RecipeStat[] }
  | { tool: "slope"; unit: "degree" | "percent" }
  | { tool: "contours"; interval?: number; levels?: number[]; as: "lines" | "areas" }
  | { tool: "zonal"; layer: string; measure: RecipeMeasure; stats: RecipeRasterStat[] }
  /** Experimental: a tool that the operator installed (tool.ts). */
  | {
      tool: "custom";
      name: string;
      /** A layer for each input but the first, which is the result so far. */
      inputs: Record<string, string>;
      params: Record<string, unknown>;
    };

export interface Recipe {
  version: 1;
  source: string;
  steps: RecipeStep[];
}

// ---------------------------------------------------------------------------
// Checking a recipe, and what each step gives. Pure: the panel runs it while
// somebody edits, the server's answer is the one that counts.

/** Limits on one recipe (D-253). */
export const RECIPE_LIMITS = {
  steps: 10,
  /** Different layers, the source included. */
  sources: 10,
  /** Metres. */
  distance: 1_000_000,
  /** Characters of a field's name. */
  nameLength: 63,
  take: 50,
  stats: 20,
  by: 10,
} as const;

/** Karta's own number of a feature, in uploaded and made layers: never a field. */
const KEY_COLUMN = "karta_fid";
/** The made layer's own columns, which no field can be named after. */
const OWN_COLUMNS: readonly string[] = [KEY_COLUMN, "geom"];
// As for the fields of any uploaded layer (karta-app's registry/field-names.ts):
// PostgreSQL's own columns, those the tile queries add, and { and }, which mark a
// field in a label's text.
const RESERVED: readonly string[] = [
  ...OWN_COLUMNS,
  "ctid",
  "xmin",
  "xmax",
  "cmin",
  "cmax",
  "tableoid",
  "$type",
  "$id",
];
const RESERVED_PREFIX = "__karta_";
const FORBIDDEN = /[\p{Cc}\p{Cs}{}]/u;

/** null: mixed, or not known. */
export type GeometryFamily = "point" | "line" | "polygon" | null;

/** Point, MultiPointZ, ... → the family. */
export function geometryFamily(geometryType: string | null | undefined): GeometryFamily {
  const base = (geometryType ?? "")
    .replace(/(ZM|Z|M)$/, "")
    .replace(/^Multi/, "")
    .toLowerCase();
  if (base === "point") return "point";
  if (base === "linestring" || base === "curve" || base === "compoundcurve") return "line";
  if (base === "polygon" || base === "surface" || base === "curvepolygon") return "polygon";
  return null;
}

/** What there is at one point of a recipe. */
export interface RecipeShape {
  /** A raster has no family and no fields. */
  kind: "vector" | "raster";
  geometryFamily: GeometryFamily;
  fields: RuleAttribute[];
}

export interface RecipeProblem {
  /** The step's number, from 1; 0 for the source, null for the recipe as a whole. */
  step: number | null;
  /** Where in the step, e.g. `where.all[0].value` or `stats[1].as`; empty for the step itself. */
  path: string;
  message: string;
}

export interface RecipeCheck {
  /** Typed, when nothing is wrong. */
  recipe: Recipe | null;
  /** After the source (first), then after each step: a best guess where something is wrong. */
  steps: RecipeShape[];
  problems: RecipeProblem[];
}

const UNKNOWN_LAYER = "This layer can't be used: it is gone, or you can't open it.";
const RELATIONS: readonly unknown[] = ["intersects", "within", "contains", "near"];
const STAT_OPS: readonly unknown[] = ["count", "sum", "avg", "min", "max"];
const ORDERED: readonly AttributeKind[] = ["number", "text", "date", "timestamp", "timestamptz"];

const STEP_KEYS: Record<RecipeStep["tool"], readonly string[]> = {
  filter: ["where"],
  buffer: ["distance"],
  clip: ["layer", "where"],
  erase: ["layer", "where"],
  select: ["layer", "where", "relation", "distance", "keep"],
  join: ["layer", "where", "relation", "distance", "take", "stats"],
  dissolve: ["by", "stats"],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** PostgreSQL cuts a name at 63 bytes, not characters. */
function utf8Length(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/** The type of a number over several features. */
export function statType(op: RecipeStatOp, fieldType: string): string {
  if (op === "count") return "bigint";
  return op === "sum" || op === "avg" ? "double precision" : fieldType;
}

/** The layers a recipe reads, each once, the source first. Works on an unchecked one too. */
export function recipeLayers(recipe: unknown): string[] {
  if (!isRecord(recipe)) return [];
  const steps = Array.isArray(recipe.steps) ? recipe.steps : [];
  const ids = [recipe.source, ...steps.map((step) => (isRecord(step) ? step.layer : undefined))];
  return [...new Set(ids.filter((id): id is string => typeof id === "string"))];
}

/** The fields of a layer that a recipe may name: all but Karta's own number. */
export const recipeFields = <T extends { name: string }>(fields: readonly T[]): T[] =>
  fields.filter((field) => field.name !== KEY_COLUMN);

/** What a source hands on: `geom` is the made layer's own. */
function sourceShape(layer: RecipeShape): RecipeShape {
  return {
    geometryFamily: layer.geometryFamily,
    fields: layer.fields.filter((field) => !OWN_COLUMNS.includes(field.name)),
  };
}

/**
 * Checks a recipe against the layers it may read. A layer that is not in `layers`
 * can't be used; a text in its place says why. Whether the layers may be read, the
 * depth of recipes on recipes, and cycles are for the caller.
 */
export function checkRecipe(
  value: unknown,
  layers: ReadonlyMap<string, RecipeShape | string>,
): RecipeCheck {
  const problems: RecipeProblem[] = [];
  const steps: RecipeShape[] = [];
  let at: number | null = null;
  const fail = (path: string, message: string) => {
    if (problems.length < 50) problems.push({ step: at, path, message });
  };
  const done = (): RecipeCheck => ({
    recipe: problems.length ? null : (value as Recipe),
    steps,
    problems,
  });
  const extraKeys = (node: Record<string, unknown>, allowed: readonly string[], path = "") => {
    for (const key of Object.keys(node)) {
      if (!allowed.includes(key)) fail(path ? `${path}.${key}` : key, "Is not allowed here.");
    }
  };
  const layerAt = (id: unknown, path: string): RecipeShape | undefined => {
    if (typeof id !== "string" || id === "") {
      fail(path, "Choose a layer.");
      return undefined;
    }
    const layer = layers.get(id) ?? UNKNOWN_LAYER;
    if (typeof layer !== "string") return { ...layer, fields: recipeFields(layer.fields) };
    fail(path, layer);
    return undefined;
  };
  const rule = (where: unknown, fields: readonly RuleAttribute[]) => {
    const checked = validateRowRule(where, fields);
    if (checked.ok) return;
    for (const { path, message } of checked.errors) {
      fail(path ? `where.${path}` : "where", `The condition ${message}.`);
    }
  };
  const distance = (metres: unknown) => {
    if (typeof metres !== "number" || !Number.isFinite(metres) || metres <= 0) {
      fail("distance", "Enter a distance in metres, more than 0.");
    } else if (metres > RECIPE_LIMITS.distance) {
      fail("distance", `Enter at most ${RECIPE_LIMITS.distance} metres.`);
    }
  };
  /** A list, if it is one and not too long. */
  const list = (items: unknown, path: string, most: number): unknown[] => {
    if (items === undefined) return [];
    if (!Array.isArray(items)) {
      fail(path, "Must be a list.");
      return [];
    }
    if (items.length > most) fail(path, `Give at most ${most}.`);
    return items.slice(0, most);
  };
  const fieldAt = (name: unknown, path: string, fields: readonly RuleAttribute[]) => {
    if (typeof name !== "string" || name === "") {
      fail(path, "Choose a field.");
      return undefined;
    }
    const field = fields.find((item) => item.name === name);
    if (!field) fail(path, `There is no field “${name}” here.`);
    return field;
  };
  /** Adds a new field to `to`, unless its name is no good. */
  const add = (as: unknown, path: string, type: string, to: RuleAttribute[]) => {
    if (typeof as !== "string" || as.trim() === "") {
      fail(path, "Enter a name for the new field.");
    } else if (as !== as.trim() || FORBIDDEN.test(as)) {
      fail(path, "The name has a character that a field can't have there.");
    } else if (utf8Length(as) > RECIPE_LIMITS.nameLength) {
      fail(path, `The name may have at most ${RECIPE_LIMITS.nameLength} characters.`);
    } else if (RESERVED.includes(as.toLowerCase()) || as.startsWith(RESERVED_PREFIX)) {
      fail(path, `“${as}” is a name that Karta uses itself. Choose another one.`);
    } else if (to.some((field) => field.name.toLowerCase() === as.toLowerCase())) {
      fail(path, `There is already a field called “${as}”. Choose another name.`);
    } else {
      to.push({ name: as, type });
    }
  };
  const stat = (
    item: unknown,
    path: string,
    from: readonly RuleAttribute[] | undefined,
    to: RuleAttribute[],
  ) => {
    if (!isRecord(item)) return fail(path, "Must be a number over several features.");
    extraKeys(item, ["op", "field", "as"], path);
    if (!STAT_OPS.includes(item.op)) {
      return fail(`${path}.op`, "Choose count, sum, avg, min or max.");
    }
    const op = item.op as RecipeStatOp;
    if (op === "count") {
      if (item.field !== undefined) fail(`${path}.field`, "A count takes no field.");
      return add(item.as, `${path}.as`, statType(op, ""), to);
    }
    // Without the layer its fields aren't known, which is said already.
    if (!from) return;
    const field = fieldAt(item.field, `${path}.field`, from);
    if (!field) return;
    const kind = attributeKind(field.type);
    if ((op === "sum" || op === "avg") && kind !== "number") {
      fail(`${path}.field`, `“${field.name}” is not a number.`);
    } else if (!ORDERED.includes(kind)) {
      fail(`${path}.field`, `“${field.name}” has no lowest or highest value.`);
    }
    add(item.as, `${path}.as`, statType(op, field.type), to);
  };
  const stats = (items: unknown, from: readonly RuleAttribute[] | undefined, to: RuleAttribute[]) =>
    list(items, "stats", RECIPE_LIMITS.stats).forEach((item, i) => {
      stat(item, `stats[${i}]`, from, to);
    });
  const related = (step: Record<string, unknown>) => {
    if (!RELATIONS.includes(step.relation)) {
      fail("relation", "Choose intersects, within, contains or near.");
    } else if (step.relation === "near") distance(step.distance);
    else if (step.distance !== undefined) fail("distance", "Only near takes a distance.");
  };

  if (!isRecord(value)) {
    fail("", "This is not a recipe.");
    return done();
  }
  extraKeys(value, ["version", "source", "steps"]);
  if (value.version !== 1) fail("version", "The version must be 1.");
  if (recipeLayers(value).length > RECIPE_LIMITS.sources) {
    fail("", `A recipe can use at most ${RECIPE_LIMITS.sources} layers.`);
  }
  if (!Array.isArray(value.steps)) fail("steps", "Must be a list of steps.");
  else if (value.steps.length > RECIPE_LIMITS.steps) {
    fail("steps", `A recipe can have at most ${RECIPE_LIMITS.steps} steps.`);
  }

  at = 0;
  const source = layerAt(value.source, "source");
  let shape: RecipeShape = source ? sourceShape(source) : { geometryFamily: null, fields: [] };
  // After a layer that can't be used the fields aren't known, so they aren't checked.
  let known = source !== undefined;
  steps.push(shape);

  const rawSteps = Array.isArray(value.steps) ? value.steps.slice(0, RECIPE_LIMITS.steps) : [];
  rawSteps.forEach((step: unknown, i) => {
    at = i + 1;
    const before = shape;
    if (!isRecord(step) || typeof step.tool !== "string" || !Object.hasOwn(STEP_KEYS, step.tool)) {
      fail("tool", "Is not a step that Karta knows.");
      steps.push(shape);
      return;
    }
    const tool = step.tool as RecipeStep["tool"];
    extraKeys(step, ["tool", ...STEP_KEYS[tool]]);
    let other: RecipeShape | undefined;
    if (STEP_KEYS[tool].includes("layer")) {
      other = layerAt(step.layer, "layer");
      if (other && step.where !== undefined) rule(step.where, other.fields);
    }
    switch (tool) {
      case "filter":
        if (known) rule(step.where, before.fields);
        break;
      case "buffer":
        distance(step.distance);
        shape = { ...before, geometryFamily: "polygon" };
        break;
      case "clip":
      case "erase":
        if (other?.geometryFamily === "point" || other?.geometryFamily === "line") {
          fail("layer", "This step needs a layer with areas. Make areas with a buffer first.");
        }
        break;
      case "select":
        related(step);
        if (step.keep !== "matching" && step.keep !== "others") {
          fail("keep", "Choose matching or others.");
        }
        break;
      case "join": {
        related(step);
        const fields = [...before.fields];
        const take = list(step.take, "take", RECIPE_LIMITS.take);
        take.forEach((item, n) => {
          const path = `take[${n}]`;
          if (!isRecord(item)) {
            fail(path, "Must be a field and its new name.");
            return;
          }
          extraKeys(item, ["field", "as"], path);
          if (!other) return;
          const field = fieldAt(item.field, `${path}.field`, other.fields);
          if (field) add(item.as, `${path}.as`, field.type, fields);
        });
        stats(step.stats, other?.fields, fields);
        if (take.length === 0 && !(Array.isArray(step.stats) && step.stats.length > 0)) {
          fail("", "Add at least one field.");
        }
        if (!other) known = false;
        shape = { ...before, fields };
        break;
      }
      case "dissolve": {
        const fields: RuleAttribute[] = [];
        if (step.by === undefined) fail("by", "Must be a list.");
        list(step.by, "by", RECIPE_LIMITS.by).forEach((name, n) => {
          if (!known) return;
          const field = fieldAt(name, `by[${n}]`, before.fields);
          if (!field) return;
          if (fields.includes(field)) fail(`by[${n}]`, `“${field.name}” is there twice.`);
          else if (attributeKind(field.type) === "other") {
            fail(`by[${n}]`, `Features can't be merged by the values of “${field.name}”.`);
          } else fields.push(field);
        });
        stats(step.stats, known ? before.fields : undefined, fields);
        shape = { ...before, fields };
        break;
      }
    }
    steps.push(shape);
  });
  return done();
}
