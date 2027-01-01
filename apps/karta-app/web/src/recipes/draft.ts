/**
 * The recipe editor's model (D-253), apart from the UI. A step keeps everything that
 * was entered, also what is not finished, so nothing is lost when something is wrong.
 * `readDraft` builds the recipe and checks it with the validator the server uses, which
 * also says what the features are before and after each step.
 */
import {
  checkRecipe,
  geometryFamily,
  type Recipe,
  type RecipeMeasure,
  type RecipeProblem,
  type RecipeRelation,
  type RecipeShape,
  type RecipeStatOp,
  type RecipeStep,
  rasterShape,
  recipeFields,
} from "@karta/job-types/recipe";
import { attributeKind } from "@karta/job-types/row-rule";
import type { ToolManifest } from "@karta/job-types/tool";
import type { Layer, LayerAttribute } from "../api/types.ts";
import { OWN_COLUMNS } from "../layers/fieldTypes.ts";
import {
  type CheckedDraft,
  checkDraft,
  type GroupDraft,
  type NodeDraft,
  newId,
  newRule,
  ruleToDraft,
  takesNoValue,
} from "../permissions/ruleDraft.ts";
import { paramValue } from "./params.ts";
import { TOOL_ORDER, type Tool } from "./words.ts";

export type Unit = "m" | "km";

/** A field that a join adds, or a number over several features or cells. */
export interface AddedDraft {
  id: string;
  /** `take`: the field as it is. */
  op: RecipeStatOp | "take" | "mean";
  /** Of a raster there is none to choose. */
  field: string;
  /** Null: the suggested name, which follows the choices. */
  as: string | null;
}

export interface StepDraft {
  id: string;
  tool: Tool;
  /** The other layer; "" until one is chosen. */
  layer: string;
  /** A filter's own rule, or which features of the other layer count; null: all of them. */
  where: GroupDraft | null;
  relation: RecipeRelation;
  distance: number | null;
  unit: Unit;
  /** Keep those that don't match. */
  others: boolean;
  added: AddedDraft[];
  by: string[];
  /** Steepness in percent, not in degrees. */
  percent: boolean;
  /** Contours: what they become, and whether they come at every `interval` or at `levels`. */
  as: "areas" | "lines";
  regular: boolean;
  interval: number | null;
  /** As typed: "5, 10, 20". */
  levels: string;
  measure: RecipeMeasure;
  /** An installed tool: its name, a layer for each input but the first, and its settings. */
  name: string;
  inputs: Record<string, string>;
  /** What isn't set is not there. A list can be the text it is typed as (params.ts). */
  params: Record<string, unknown>;
}

export interface RecipeDraft {
  source: string;
  steps: StepDraft[];
}

export type LayersById = ReadonlyMap<string, Layer>;
/** The manifest of each installed tool, or why it can't be used. */
export type Manifests = ReadonlyMap<string, ToolManifest | string>;
const NO_TOOLS: Manifests = new Map();
export function toolOf(manifests: Manifests, name: string): ToolManifest | undefined {
  const manifest = manifests.get(name);
  return typeof manifest === "object" ? manifest : undefined;
}

const usesLayer = (tool: Tool) =>
  tool === "clip" || tool === "erase" || tool === "select" || tool === "join" || tool === "zonal";
/** Whether only some features of the other layer can count. */
const usesWhere = (tool: Tool) => usesLayer(tool) && tool !== "zonal";
/** These work on a raster, all others on features. */
const onRaster = (tool: Tool) => tool === "slope" || tool === "contours";
const usesRelation = (tool: Tool) => tool === "select" || tool === "join";
export const usesDistance = (step: Pick<StepDraft, "tool" | "relation">) =>
  step.tool === "buffer" || (usesRelation(step.tool) && step.relation === "near");
export { usesLayer, usesRelation, usesWhere };

export function newStep(tool: Tool, before: RecipeShape, name = ""): StepDraft {
  return {
    id: newId(),
    tool,
    layer: "",
    where: tool === "filter" ? newRule(before.fields) : null,
    relation: tool === "select" ? "near" : "intersects",
    distance: null,
    unit: "km",
    others: false,
    added: tool === "join" ? [newAdded("take")] : tool === "zonal" ? [newAdded("mean")] : [],
    by: [],
    percent: false,
    as: "areas",
    regular: false,
    interval: null,
    levels: "",
    measure: "value",
    name,
    inputs: {},
    params: {},
  };
}

export const newAdded = (op: AddedDraft["op"]): AddedDraft => ({
  id: newId(),
  op,
  field: "",
  as: null,
});

// ---------------------------------------------------------------------------
// What the features are

export const FAMILY_LABEL: Record<NonNullable<RecipeShape["geometryFamily"]>, string> = {
  point: "Points",
  line: "Lines",
  polygon: "Areas",
};

/** The fields of a layer, without its geometry and Karta's own number. */
export const fieldsOf = (layer: Layer): LayerAttribute[] =>
  recipeFields(layer.attributes).filter((attribute) => attribute.name !== layer.geometryColumn);

const UNKNOWN_SHAPE: RecipeShape = { kind: "vector", geometryFamily: null, fields: [] };

export const isCategorical = (layer: Layer) => layer.raster?.settings.categorical === true;

/** What there is at the start, or why it can't be used. */
export const shapeOf = (layer: Layer): RecipeShape | string =>
  layer.kind === "raster"
    ? rasterShape(layer.raster)
    : {
        kind: "vector",
        geometryFamily: geometryFamily(layer.geometryType),
        fields: fieldsOf(layer),
      };
const shapesOf = (layers: LayersById) =>
  new Map([...layers].map(([id, layer]) => [id, shapeOf(layer)]));

/** The fields an operation can use. */
export const fieldsFor = (op: AddedDraft["op"], fields: readonly LayerAttribute[]) =>
  op === "sum" || op === "avg"
    ? fields.filter((field) => attributeKind(field.type) === "number")
    : op === "min" || op === "max"
      ? fields.filter((field) =>
          ["number", "text", "date", "timestamp", "timestamptz"].includes(
            attributeKind(field.type),
          ),
        )
      : [...fields];

const slugOf = (text: string) =>
  text
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);

/** A free name for what is added: the field's own, or one that says where it is from. */
function suggestName(item: AddedDraft, title: string, taken: ReadonlySet<string>): string {
  const from = slugOf(title);
  const names =
    item.op === "take"
      ? [item.field, from ? `${from}_${item.field}` : ""]
      : item.op === "count"
        ? [from ? `${from}_count` : "count"]
        : [`${item.field}_${item.op}`];
  const free = names.filter((name) => name !== "").map((name) => name.slice(0, 60));
  const found = free.find((name) => !taken.has(name.toLowerCase()));
  if (found) return found;
  const base = free.at(-1) ?? "field";
  let number = 2;
  while (taken.has(`${base}_${number}`.toLowerCase())) number += 1;
  return `${base}_${number}`;
}

// ---------------------------------------------------------------------------
// Reading a draft

/** What is wrong with a step, beside the control it is about. */
export interface StepErrors {
  layer?: string;
  distance?: string;
  /** The interval or the values of contours. */
  values?: string;
  /** Of an installed tool, by their names. */
  inputs?: Record<string, string>;
  params?: Record<string, string>;
  /** By the id of what is added. */
  added?: Record<string, string>;
  /** On the step as a whole. */
  step?: string[];
}

export interface ReadStep {
  before: RecipeShape;
  /** The names of what the step adds, by its id: typed or suggested. */
  names: Record<string, string>;
  /** Its rule says itself what is wrong with it, beside its own conditions. */
  rule: CheckedDraft | null;
  /** The parts of the rule that are still empty: not a mistake yet. */
  unfilled: ReadonlySet<string>;
  /** What is not filled in yet: told once the person wants to go on. */
  missing: StepErrors;
  /** What can't be right, whatever comes next: told at once. */
  wrong: StepErrors;
}

export interface ReadDraft {
  steps: ReadStep[];
  /** What the made layer is; a best guess while something is wrong. */
  result: RecipeShape;
  /** Of the source, or of the recipe as a whole. */
  problems: { source: string[]; whole: string[] };
  /** What is still to come: a recipe ends in features, not in a raster. */
  goOn: string | null;
  /** Null while something is missing or wrong. */
  recipe: Recipe | null;
}

/** Whether a condition can stay when its layer becomes another one. */
export function ruleFits(node: NodeDraft, fields: readonly LayerAttribute[]): boolean {
  if (node.kind === "group") return node.items.every((item) => ruleFits(item, fields));
  return node.kind === "area" || fields.some((field) => field.name === node.attr);
}

function unfilledIn(node: NodeDraft | null): Set<string> {
  if (!node) return new Set();
  if (node.kind === "group") return new Set(node.items.flatMap((item) => [...unfilledIn(item)]));
  const empty =
    node.kind === "area" ? node.text === "" : node.value === "" && !takesNoValue(node.op);
  return new Set(empty ? [node.id] : []);
}

/** 0.1 km is 100 m, not 100.00000000000001. */
const metresOf = ({ distance, unit }: StepDraft): number | null =>
  distance === null ? null : Number((unit === "km" ? distance * 1000 : distance).toPrecision(12));

interface BuiltStep {
  /** The step as it is sent; what is missing is null or empty in it. */
  raw: unknown;
  names: Record<string, string>;
  rule: CheckedDraft | null;
}

/** "5, 10, 20" → the numbers; what isn't one stays a text, which the check refuses. */
export const numbersIn = (text: string): (number | string)[] =>
  text
    .split(/[\s,;]+/)
    .filter((item) => item !== "")
    .map((item) => (Number.isFinite(Number(item)) ? Number(item) : item));

function buildCustom({ name, inputs, params }: StepDraft, manifests: Manifests) {
  const known = toolOf(manifests, name)?.params.properties ?? {};
  return {
    tool: "custom",
    name,
    inputs: Object.fromEntries(Object.entries(inputs).filter(([, layer]) => layer !== "")),
    params: Object.fromEntries(
      Object.entries(params).map(([key, value]) => {
        const param = Object.hasOwn(known, key) ? known[key] : undefined;
        return [key, param ? paramValue(param, value) : value];
      }),
    ),
  };
}

function buildStep(
  draft: StepDraft,
  before: RecipeShape,
  layers: LayersById,
  manifests: Manifests,
): BuiltStep {
  if (draft.tool === "custom") {
    return { raw: buildCustom(draft, manifests), names: {}, rule: null };
  }
  const { tool, relation } = draft;
  const other = usesLayer(tool) ? layers.get(draft.layer) : undefined;
  const from = tool === "join" ? (other ? fieldsOf(other) : []) : before.fields;
  const kept =
    tool === "dissolve"
      ? before.fields.filter((field) => draft.by.includes(field.name))
      : before.fields;

  // Names that were typed go first, so that a suggestion never takes one.
  const typed = draft.added.flatMap((item) => (item.as === null ? [] : [item.as.trim()]));
  // In lower case, as the check compares them.
  const taken = new Set(
    [...OWN_COLUMNS, ...kept.map((field) => field.name), ...typed].map((name) =>
      name.toLowerCase(),
    ),
  );
  const names: Record<string, string> = {};
  for (const item of draft.added) {
    const known =
      tool === "zonal"
        ? other !== undefined
        : item.op === "count" || from.some((field) => field.name === item.field);
    if (item.as !== null) names[item.id] = item.as;
    else if (known) {
      // Of a raster: "elevation_mean", "elevation_slope_mean".
      const measured = [slugOf(other?.title ?? ""), draft.measure === "value" ? "" : "slope"]
        .filter((part) => part !== "")
        .join("_");
      const name =
        tool === "zonal"
          ? suggestName({ ...item, field: measured || "raster" }, "", taken)
          : suggestName(item, tool === "join" ? (other?.title ?? "") : "", taken);
      names[item.id] = name;
      taken.add(name.toLowerCase());
    }
  }

  const rule = draft.where
    ? checkDraft(draft.where, tool === "filter" ? before.fields : other ? fieldsOf(other) : [])
    : null;
  const where = rule && { where: rule.rule };
  const metres = metresOf(draft);
  const nameOf = (item: AddedDraft) => (names[item.id] ?? "").trim();
  const take = draft.added
    .filter((item) => item.op === "take")
    .map((item) => ({ field: item.field, as: nameOf(item) }));
  const stats = draft.added
    .filter((item) => item.op !== "take")
    .map((item) => ({
      op: item.op,
      ...(item.op !== "count" && tool !== "zonal" && { field: item.field }),
      as: nameOf(item),
    }));
  const raw = {
    tool,
    ...(usesLayer(tool) && { layer: draft.layer }),
    ...((tool === "filter" || usesWhere(tool)) && where),
    ...(usesRelation(tool) && { relation }),
    ...(usesDistance(draft) && { distance: metres }),
    ...(tool === "select" && { keep: draft.others ? "others" : "matching" }),
    ...(tool === "dissolve" && { by: draft.by }),
    ...(tool === "slope" && { unit: draft.percent ? "percent" : "degree" }),
    ...(tool === "contours" && {
      ...(draft.regular ? { interval: draft.interval } : { levels: numbersIn(draft.levels) }),
      as: draft.as,
    }),
    ...(tool === "zonal" && { measure: draft.measure }),
    ...(take.length > 0 && { take }),
    ...(stats.length > 0 && { stats }),
  };
  return { raw, names, rule };
}

/** Puts a problem of a step beside its control, by its path in the recipe. */
function placeProblem(draft: StepDraft, { path, message }: RecipeProblem, to: ReadStep) {
  const added = /^(take|stats)\[(\d+)\](?:\.(\w+))?/.exec(path);
  const own = draft.tool === "custom" ? /^(inputs|params)\.(\w+)/.exec(path) : null;
  if (path === "layer") {
    (draft.layer ? to.wrong : to.missing).layer = message;
  } else if (path === "distance") {
    const { distance } = draft;
    if (distance === null) to.missing.distance = "Enter a distance.";
    else to.wrong.distance = distance <= 0 ? "Enter more than 0." : "Enter at most 1000 km.";
  } else if (draft.tool === "contours" && /^(interval|levels)/.test(path)) {
    if (draft.regular ? draft.interval === null : draft.levels.trim() === "") {
      to.missing.values = draft.regular ? "Enter a number." : "Enter at least one value.";
    } else {
      const typo = !draft.regular && numbersIn(draft.levels).some((n) => typeof n === "string");
      to.wrong.values ??= typo ? "Enter numbers with commas between them: 5, 10, 20." : message;
    }
  } else if (own) {
    const [, part, name = ""] = own as unknown as [string, "inputs" | "params", string];
    const set = part === "inputs" ? draft.inputs[name] : draft.params[name];
    const place = set === undefined || set === "" ? to.missing : to.wrong;
    place[part] = { [name]: message, ...place[part] };
  } else if (added) {
    const items = draft.added.filter((item) => (item.op === "take") === (added[1] === "take"));
    const item = items[Number(added[2])];
    if (!item) return;
    const unfinished = added[3] === "field" ? !item.field : !(to.names[item.id] ?? "").trim();
    // The name is only suggested once the field is chosen.
    if (added[3] === "as" && !item.field && item.op !== "count" && draft.tool !== "zonal") return;
    const place = unfinished ? to.missing : to.wrong;
    place.added = { ...place.added, [item.id]: message };
  } else if (!path.startsWith("where") || to.rule?.valid) {
    const adds = draft.tool === "join" || draft.tool === "zonal";
    const place = adds && draft.added.length === 0 ? to.missing : to.wrong;
    place.step = [...(place.step ?? []), message];
  } else if (!to.rule) {
    to.missing.step = ["Say which features to keep."];
  }
}

export function readDraft(
  draft: RecipeDraft,
  layers: LayersById,
  /** What the server found besides: it alone knows who may read what. */
  more: readonly RecipeProblem[] = [],
  manifests: Manifests = NO_TOOLS,
): ReadDraft {
  const shapes = shapesOf(layers);
  const check = (steps: unknown[]) =>
    checkRecipe({ version: 1, source: draft.source, steps }, shapes, manifests);
  const raw: unknown[] = [];
  const steps = draft.steps.map((step): ReadStep => {
    const before = check(raw).steps.at(-1) ?? UNKNOWN_SHAPE;
    const { raw: built, names, rule } = buildStep(step, before, layers, manifests);
    raw.push(built);
    const unfilled = unfilledIn(step.where);
    // An empty text is a valid value, but here it is one that nobody has typed yet.
    for (const id of unfilled) {
      if (rule && !rule.errors.has(id)) rule.errors.set(id, ["Enter a value."]);
    }
    return { before, names, rule, unfilled, missing: {}, wrong: {} };
  });
  const { recipe, steps: after, problems: found } = check(raw);
  const result = after.at(-1) ?? UNKNOWN_SHAPE;
  // The check says it last, of the last step.
  const goOn = result.kind === "raster" ? (found.pop()?.message ?? null) : null;
  const problems: ReadDraft["problems"] = { source: [], whole: [] };
  for (const problem of [...found, ...more]) {
    const at = problem.step ?? -1;
    const [step, read] = [draft.steps[at - 1], steps[at - 1]];
    if (step && read) placeProblem(step, problem, read);
    else problems[at === 0 ? "source" : "whole"].push(problem.message);
  }
  const unfinished = steps.some((step) => step.unfilled.size > 0);
  return {
    steps,
    result,
    problems,
    goOn,
    recipe: unfinished ? null : recipe,
  };
}

// ---------------------------------------------------------------------------
// A stored recipe → draft

export function draftOf(
  recipe: Recipe,
  layers: LayersById,
  manifests: Manifests = NO_TOOLS,
): RecipeDraft {
  const { steps } = checkRecipe(recipe, shapesOf(layers), manifests);
  return {
    source: recipe.source,
    steps: recipe.steps.map((step, index) =>
      stepDraftOf(step, steps[index] ?? UNKNOWN_SHAPE, layers),
    ),
  };
}

function stepDraftOf(step: RecipeStep, before: RecipeShape, layers: LayersById): StepDraft {
  const layer = "layer" in step ? step.layer : "";
  const other = layers.get(layer);
  const metres = "distance" in step ? step.distance : undefined;
  const km = metres === undefined || metres >= 1000;
  const added: AddedDraft[] = [
    ...("take" in step ? (step.take ?? []) : []).map((item) => ({
      id: newId(),
      op: "take" as const,
      ...item,
    })),
    ...("stats" in step ? (step.stats ?? []) : []).map((item) => ({
      id: newId(),
      op: item.op,
      field: "field" in item ? (item.field ?? "") : "",
      as: item.as,
    })),
  ];
  const fields = step.tool === "filter" ? before.fields : other ? fieldsOf(other) : [];
  return {
    ...newStep(step.tool, before),
    layer,
    where: "where" in step && step.where ? ruleToDraft(step.where, fields) : null,
    ...("relation" in step && { relation: step.relation }),
    distance: metres === undefined ? null : km ? Number((metres / 1000).toPrecision(12)) : metres,
    unit: km ? "km" : "m",
    others: "keep" in step && step.keep === "others",
    added,
    by: "by" in step ? step.by : [],
    ...(step.tool === "slope" && { percent: step.unit === "percent" }),
    ...(step.tool === "contours" && {
      as: step.as,
      regular: step.interval !== undefined,
      interval: step.interval ?? null,
      levels: (step.levels ?? []).join(", "),
    }),
    ...(step.tool === "zonal" && { measure: step.measure }),
    ...(step.tool === "custom" && { name: step.name, inputs: step.inputs, params: step.params }),
  };
}

// ---------------------------------------------------------------------------
// What can come next

/** Whether a step can go at `at`: it takes what is there, and the next one takes what it gives. */
function fitsAt(tool: Tool, { steps }: RecipeDraft, before: RecipeShape, at: number): boolean {
  if (onRaster(tool) !== (before.kind === "raster")) return false;
  if (tool === "slope" && steps.some((step) => step.tool === "slope")) return false;
  if (tool === "zonal" && before.geometryFamily !== "polygon") return false;
  const next = steps[at]?.tool;
  return next === undefined || onRaster(next) === (tool === "slope");
}

const shapeAt = (read: ReadDraft, at: number) => read.steps[at]?.before ?? read.result;

/** Karta's own steps that can go there, in the order they are offered. */
export const stepsFor = (draft: RecipeDraft, read: ReadDraft, at: number): Tool[] =>
  TOOL_ORDER.filter((tool) => fitsAt(tool, draft, shapeAt(read, at), at));

/** Whether an installed tool can go there. */
export function toolFits(manifest: ToolManifest, draft: RecipeDraft, read: ReadDraft, at: number) {
  const before = shapeAt(read, at);
  const geometry = manifest.inputs[0]?.geometry;
  return fitsAt("custom", draft, before, at) && (!geometry || geometry === before.geometryFamily);
}

// ---------------------------------------------------------------------------
// Changing a draft

export const insertStep = (draft: RecipeDraft, at: number, step: StepDraft): RecipeDraft => ({
  ...draft,
  steps: [...draft.steps.slice(0, at), step, ...draft.steps.slice(at)],
});

export function moveStep(draft: RecipeDraft, id: string, to: number): RecipeDraft {
  const step = draft.steps.find((item) => item.id === id);
  if (!step) return draft;
  return insertStep({ ...draft, steps: draft.steps.filter((item) => item !== step) }, to, step);
}
