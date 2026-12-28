/**
 * What on a layer no longer fits its table's columns, when Refresh captures
 * them again (D-132). The same checks as a vector re-ingest (D-117, in the
 * worker's vector_ingest.py), so both refuse and warn about the same things.
 */
import { type RuleAttribute, validateRowRule } from "@karta/job-types/row-rule";

export interface ColumnAttribute {
  name: string;
  type: string;
}

export interface RuleRow {
  id: string;
  teamId: string;
  teamName: string;
  action: string;
  rowFilter: unknown;
}

export interface Misfit {
  /** Permissions whose row rule no longer validates. */
  permissions: { id: string; teamId: string; teamName: string; action: string }[];
  /** Columns the layer still uses that the table lacks, sorted. */
  missing: string[];
  /** The feature-id column, when it is gone. */
  featureIdColumn: string | null;
  /** The time attribute, when it is gone. */
  timeAttribute: string | null;
}

export function hasMisfit(m: Misfit): boolean {
  return m.permissions.length > 0 || m.featureIdColumn !== null || m.timeAttribute !== null;
}

/** The settings a misfit resets, as named in the job result of a re-ingest. */
export function misfitReset(m: Misfit): string[] {
  return [
    ...(m.featureIdColumn ? ["feature_id_column"] : []),
    ...(m.timeAttribute ? ["time_attribute"] : []),
  ];
}

/** Every `attr` a rule names. */
export function ruleAttributes(rule: unknown): Set<string> {
  const found = new Set<string>();
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
    } else if (typeof node === "object" && node !== null) {
      for (const [key, value] of Object.entries(node)) {
        if (key === "attr" && typeof value === "string") found.add(value);
        else walk(value);
      }
    }
  };
  walk(rule);
  return found;
}

export function checkFit(
  layer: { featureIdColumn: string | null; timeAttribute: string | null },
  rules: readonly RuleRow[],
  attributes: readonly RuleAttribute[],
): Misfit {
  const names = new Set(attributes.map((a) => a.name));
  const missing = new Set<string>();
  const misfit: Misfit = {
    permissions: [],
    missing: [],
    featureIdColumn: null,
    timeAttribute: null,
  };
  for (const rule of rules) {
    if (rule.rowFilter === null || rule.rowFilter === undefined) continue;
    if (validateRowRule(rule.rowFilter, attributes).ok) continue;
    misfit.permissions.push({
      id: rule.id,
      teamId: rule.teamId,
      teamName: rule.teamName,
      action: rule.action,
    });
    for (const name of ruleAttributes(rule.rowFilter)) if (!names.has(name)) missing.add(name);
  }
  // karta_fid is the upload's own key, never an attribute (D-089).
  const fid = layer.featureIdColumn;
  if (fid && fid !== "karta_fid" && !names.has(fid)) {
    misfit.featureIdColumn = fid;
    missing.add(fid);
  }
  const time = layer.timeAttribute;
  if (time && !names.has(time)) {
    misfit.timeAttribute = time;
    missing.add(time);
  }
  misfit.missing = [...missing].sort();
  return misfit;
}

/** One message for a refused refresh: what is missing and what it affects. */
export function misfitMessage(m: Misfit): string {
  const parts: string[] = [];
  if (m.missing.length > 0) {
    const listed = m.missing.map((n) => `"${n}"`).join(", ");
    parts.push(
      `The table no longer has the ${m.missing.length === 1 ? "column" : "columns"} ${listed}, which this layer uses.`,
    );
  }
  const count = m.permissions.length;
  if (count > 0)
    parts.push(count === 1 ? "1 row rule no longer fits." : `${count} row rules no longer fit.`);
  if (m.featureIdColumn) parts.push(`The feature-id column "${m.featureIdColumn}" is gone.`);
  if (m.timeAttribute) parts.push(`The time attribute "${m.timeAttribute}" is gone.`);
  parts.push("To go ahead, refresh again and allow removing what no longer fits.");
  return parts.join(" ");
}

const EDITOR_KEY = "karta:editor";
/**
 * The keys in the visual editor's model (web/src/styles/model.ts) whose string
 * value names an attribute, in version 1 and in each drawing of version 2
 * (D-229): `attribute` in the categorized, graduated, label and size settings,
 * any key ending in `Attribute`, and `attr` in the conditions of a drawing's
 * filter, which is a row rule.
 */
export const isEditorAttributeKey = (key: string): boolean =>
  key === "attribute" || key === "attr" || key.endsWith("Attribute");
// Expressions whose arguments are data: a list in it is not an expression.
const DATA_EXPRESSIONS = new Set(["literal", "within", "distance"]);
const COMPARISONS = new Set(["==", "!=", ">", ">=", "<", "<="]);
// The older filters that name a property first.
const LEGACY_TESTS = new Set([...COMPARISONS, "in", "!in", "has", "!has"]);
const LEGACY_GROUPS = new Set(["all", "any", "none"]);
// The properties whose text may hold {field} (`tokens` in MapLibre's style spec).
const TOKEN_PROPERTIES = new Set(["text-field", "icon-image"]);

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Which of MapLibre's two filter syntaxes a filter is in: its `classifyFilter`. */
function filterSyntax(node: unknown): "expression" | "legacy" | "neutral" {
  if (typeof node === "boolean") return "neutral";
  if (!Array.isArray(node) || node.length === 0) return "legacy";
  const [op, first, second] = node as unknown[];
  if (op === "has") {
    if (node.length < 2 || first === "$id" || first === "$type") return "legacy";
    return node.length === 2 ? "neutral" : "expression";
  }
  if (op === "in") {
    return node.length >= 3 && (typeof first !== "string" || Array.isArray(second))
      ? "expression"
      : "legacy";
  }
  if (op === "!in" || op === "!has" || op === "none") return "legacy";
  if (COMPARISONS.has(op as string)) {
    return node.length !== 3 || Array.isArray(first) || Array.isArray(second)
      ? "expression"
      : "legacy";
  }
  if (op === "any" || op === "all") {
    const kinds = new Set(node.slice(1).map(filterSyntax));
    if (kinds.has("expression")) return "expression";
    return kinds.has("legacy") ? "legacy" : "neutral";
  }
  return "expression";
}

const SORT_KEYS = ["circle-sort-key", "line-sort-key", "fill-sort-key"];

/** What a style uses a field for, in the order it is said. */
export const STYLE_USES = ["look", "height", "base", "weight", "order", "label", "filter"] as const;
export type StyleUse = (typeof STYLE_USES)[number];
/** A label's text, and which label wins (D-231). */
const LABEL_LAYOUT = ["text-field", "symbol-sort-key"];

/**
 * What a style uses one attribute for, in its layers and in the visual editor's
 * model (D-229), because each fails in its own way once the field is gone:
 * `look` (a colour, a size, an icon) is drawn as if the value were empty; of
 * raised shapes and heat maps (D-234), shapes whose `height` it is lie flat, those
 * whose `base` it is start on the ground, and a heat map that takes its `weight`
 * from it is empty; the draw `order` (D-232) no longer follows it, a `label` does
 * not show it, or no longer goes by it where there is no room for all, and what a
 * `filter` picks is not drawn.
 */
export function styleUses(spec: unknown, name: string): StyleUse[] {
  if (!isObject(spec)) return [];
  const layers = Array.isArray(spec.layers) ? spec.layers.filter(isObject) : [];
  const model = isObject(spec.metadata) ? spec.metadata[EDITOR_KEY] : undefined;
  // Version 1 of the model has the settings of its one drawing at the top.
  const drawings = !isObject(model)
    ? []
    : Array.isArray(model.drawings)
      ? model.drawings.filter(isObject)
      : [model];
  const names = (part: Record<string, unknown>[], settings: unknown[]): boolean =>
    styleColumns({ layers: part, metadata: { [EDITOR_KEY]: settings } }).has(name);
  const without = (node: unknown, ...keys: string[]) =>
    isObject(node)
      ? Object.fromEntries(Object.entries(node).filter(([key]) => !keys.includes(key)))
      : {};
  const only = (node: unknown, keys: string[]) =>
    isObject(node)
      ? Object.fromEntries(Object.entries(node).filter(([key]) => keys.includes(key)))
      : {};
  const textOf = (layer: Record<string, unknown>) => only(layer.layout, LABEL_LAYOUT);
  // A key that names what the layer's paint does too comes with that: the size of a circle.
  const orders = layers.filter(
    (layer) =>
      names([{ layout: only(layer.layout, SORT_KEYS) }], []) &&
      !names([{ paint: layer.paint }], []),
  );
  const paints = (key: string, part = layers) =>
    names(
      part.map((layer) => ({ paint: only(layer.paint, [key]) })),
      [],
    );
  // As the form writes a weight: a feature without a value counts nothing. One written
  // another way falls back to MapLibre's own, and its heat map goes on.
  const nothingWithout = (layer: Record<string, unknown>) => {
    const weight = isObject(layer.paint) ? layer.paint["heatmap-weight"] : null;
    return Array.isArray(weight) && weight[0] === "case" && weight[2] === 0;
  };
  const weighed = layers.filter(nothingWithout);
  const used: Record<StyleUse, boolean> = {
    look: names(
      layers.map((layer) => ({
        paint: without(
          layer.paint,
          "fill-extrusion-height",
          "fill-extrusion-base",
          ...(weighed.includes(layer) ? ["heatmap-weight"] : []),
        ),
        layout: without(layer.layout, ...LABEL_LAYOUT, ...SORT_KEYS),
      })),
      drawings.map((drawing) => without(drawing, "label", "filter", "order", "raised", "heat")),
    ),
    height: paints("fill-extrusion-height"),
    // A base is held under the height, so its expression names that field too.
    base: paints("fill-extrusion-base") && !paints("fill-extrusion-height"),
    weight: paints("heatmap-weight", weighed),
    order:
      orders.length > 0 ||
      names(
        [],
        drawings.map((drawing) => drawing.order),
      ),
    label: names(
      layers.map((layer) => ({ layout: textOf(layer) })),
      drawings.map((drawing) => drawing.label),
    ),
    filter: names(
      layers.map((layer) => ({ filter: layer.filter })),
      drawings.map((drawing) => drawing.filter),
    ),
  };
  const uses = STYLE_USES.filter((use) => used[use]);
  // Only in settings that nothing is drawn by now: the raised height of a drawing that is flat again.
  return uses.length === 0 && styleColumns(spec).has(name) ? ["look"] : uses;
}

/**
 * The attributes a style reads, in both of MapLibre's syntaxes (expressions,
 * and the older filters, functions and `{field}` text), and those the visual
 * editor's settings name. The worker finds and renames the same names in
 * `karta_worker/field_names.py`; both run the cases in
 * packages/schemas/rules/fixtures/style_fields.json.
 */
export function styleColumns(spec: unknown): Set<string> {
  const found = new Set<string>();

  const expression = (node: unknown): void => {
    if (isObject(node)) {
      // The options of format, number-format and collator.
      for (const value of Object.values(node)) expression(value);
      return;
    }
    if (!Array.isArray(node)) return;
    const op: unknown = node[0];
    if (DATA_EXPRESSIONS.has(op as string)) return;
    // With a third argument they read an object given to them, which may be the
    // feature's own properties.
    const object: unknown = node[2];
    const ofFeature =
      node.length === 2 ||
      (node.length === 3 &&
        Array.isArray(object) &&
        object.length === 1 &&
        object[0] === "properties");
    if ((op === "get" || op === "has") && ofFeature && typeof node[1] === "string") {
      found.add(node[1]);
      return;
    }
    node.forEach((item, i) => {
      // ["match", input, label, output, …, fallback]: a label may be a list of values.
      if (op === "match" && i > 0 && i % 2 === 0 && i < node.length - 1) return;
      expression(item);
    });
  };

  const legacyFilter = (node: unknown): void => {
    if (!Array.isArray(node)) return;
    const [op, key] = node as unknown[];
    if (LEGACY_GROUPS.has(op as string)) {
      for (const child of node.slice(1)) legacyFilter(child);
    } else if (
      LEGACY_TESTS.has(op as string) &&
      typeof key === "string" &&
      key !== "$type" &&
      key !== "$id"
    ) {
      found.add(key);
    }
  };

  const tokens = (text: unknown): void => {
    if (typeof text !== "string") return;
    for (const match of text.matchAll(/\{([^{}]+)\}/g)) if (match[1]) found.add(match[1]);
  };

  const property = (key: string, value: unknown): void => {
    const hasTokens = TOKEN_PROPERTIES.has(key);
    if (typeof value === "string") {
      if (hasTokens) tokens(value);
    } else if (isObject(value)) {
      // An older function: of a property, or stops by zoom alone.
      if (typeof value.property === "string") found.add(value.property);
      else if (hasTokens && Array.isArray(value.stops)) {
        for (const stop of value.stops) if (Array.isArray(stop)) tokens(stop[1]);
      }
    } else expression(value);
  };

  const editor = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) editor(item);
    } else if (isObject(node)) {
      for (const [key, value] of Object.entries(node)) {
        if (isEditorAttributeKey(key) && typeof value === "string" && value) found.add(value);
        else editor(value);
      }
    }
  };

  if (!isObject(spec)) return found;
  if (Array.isArray(spec.layers)) {
    for (const layer of spec.layers) {
      if (!isObject(layer)) continue;
      if (filterSyntax(layer.filter) === "legacy") legacyFilter(layer.filter);
      else expression(layer.filter);
      for (const group of [layer.layout, layer.paint]) {
        if (isObject(group)) for (const [key, value] of Object.entries(group)) property(key, value);
      }
    }
  }
  if (isObject(spec.metadata)) editor(spec.metadata[EDITOR_KEY]);
  return found;
}

export interface StyleWarning {
  styleId: string;
  styleName: string;
  columns: string[];
}

/** Styles that read columns the table lacks. Warned about, never refused (D-117). */
export function styleWarnings(
  styles: readonly { id: string; name: string; spec: unknown }[],
  attributes: readonly ColumnAttribute[],
): StyleWarning[] {
  const names = new Set(attributes.map((a) => a.name));
  return styles.flatMap((style) => {
    const gone = [...styleColumns(style.spec)].filter((n) => !names.has(n)).sort();
    return gone.length > 0 ? [{ styleId: style.id, styleName: style.name, columns: gone }] : [];
  });
}

/**
 * What to tell whoever saves something that reads fields a layer lacks (D-237):
 * nothing is drawn or counted by them, which is easily taken for missing data.
 */
export function unknownFieldWarnings(
  read: Iterable<string>,
  attributes: readonly ColumnAttribute[],
  layer: string,
): string[] {
  const names = new Set(attributes.map((a) => a.name));
  const unknown = [...new Set(read)].filter((n) => !names.has(n)).sort();
  if (unknown.length === 0) return [];
  const listed = unknown.map((n) => `“${n}”`).join(", ");
  return [
    `${layer} has no ${unknown.length === 1 ? "field" : "fields"} ${listed}. It was saved, but what reads ${unknown.length === 1 ? "it" : "them"} finds no values. Check the spelling, capitals too.`,
  ];
}

/** Column names added and removed, each in its table's order. */
export function columnChanges(
  before: readonly ColumnAttribute[],
  after: readonly ColumnAttribute[],
): { added: string[]; removed: string[]; retyped: string[] } {
  const old = new Map(before.map((a) => [a.name, a.type]));
  const now = new Map(after.map((a) => [a.name, a.type]));
  return {
    added: after.filter((a) => !old.has(a.name)).map((a) => a.name),
    removed: before.filter((a) => !now.has(a.name)).map((a) => a.name),
    retyped: after.filter((a) => old.has(a.name) && old.get(a.name) !== a.type).map((a) => a.name),
  };
}
