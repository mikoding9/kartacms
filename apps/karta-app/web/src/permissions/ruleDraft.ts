/**
 * The rule builder's editable model of a row rule (D-084), apart from the UI.
 * Values are kept as the text the admin typed; `draftToRule` turns them into
 * constants by the attribute's kind, and `validateRowRule` (shared with the
 * server) says what is wrong, by path. `errorsByNode` puts each error on the
 * node it belongs to.
 */
import {
  type AttributeKind,
  attributeKind,
  describeRowRule,
  operatorsFor,
  type RowRule,
  type RowRuleError,
  type RowRuleOp,
  type RuleAttribute,
  validateRowRule,
} from "@karta/job-types/row-rule";

export interface ConditionDraft {
  kind: "condition";
  id: string;
  attr: string;
  op: RowRuleOp;
  /** The value as typed; a comma list for in and not in; "true"/"false" for booleans. */
  value: string;
}

export interface AreaDraft {
  kind: "area";
  id: string;
  /** Pasted GeoJSON: a Polygon or MultiPolygon, or a Feature or FeatureCollection holding one. */
  text: string;
}

export interface GroupDraft {
  kind: "group";
  id: string;
  mode: "all" | "any";
  not: boolean;
  items: NodeDraft[];
}

export type NodeDraft = ConditionDraft | AreaDraft | GroupDraft;

let counter = 0;
export const newId = () => {
  counter += 1;
  return `n${counter}`;
};

export const OP_LABEL: Record<RowRuleOp, string> = {
  eq: "is",
  ne: "is not",
  lt: "<",
  le: "≤",
  gt: ">",
  ge: "≥",
  in: "is one of",
  not_in: "is none of",
  is_null: "is empty",
  not_null: "is not empty",
  contains: "contains",
};

export const takesNoValue = (op: RowRuleOp) => op === "is_null" || op === "not_null";
export const takesList = (op: RowRuleOp) => op === "in" || op === "not_in";

export function kindOf(attributes: readonly RuleAttribute[], name: string): AttributeKind {
  const attribute = attributes.find((item) => item.name === name);
  return attribute ? attributeKind(attribute.type) : "other";
}

/** A new condition on the first attribute, with its first operator. */
export function newCondition(attributes: readonly RuleAttribute[]): ConditionDraft {
  const first = attributes.find((a) => attributeKind(a.type) !== "other") ?? attributes[0];
  const kind = first ? attributeKind(first.type) : "other";
  return {
    kind: "condition",
    id: newId(),
    attr: first?.name ?? "",
    op: operatorsFor(kind)[0] ?? "is_null",
    value: kind === "boolean" ? "true" : "",
  };
}

export const newArea = (): AreaDraft => ({ kind: "area", id: newId(), text: "" });

export function newGroup(items: NodeDraft[] = []): GroupDraft {
  return { kind: "group", id: newId(), mode: "all", not: false, items };
}

/** A new rule: one group with one condition. */
export const newRule = (attributes: readonly RuleAttribute[]): GroupDraft =>
  newGroup([newCondition(attributes)]);

// ---------------------------------------------------------------------------
// Rule → draft

function scalarText(value: unknown): string {
  return typeof value === "string" ? value : String(value);
}

// A time with a zone (timestamptz). The server reads a stored value that names
// no zone as UTC: every connection of karta-app and the worker has TimeZone=UTC,
// and the value is cast with ::timestamptz. The inputs show and take the
// reader's own time, so the builder converts both ways and stores the instant.

const STORED_TIME =
  /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?))?(?:(Z)|([+-]\d{2})(?::?(\d{2}))?)?$/i;
const TYPED_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?$/;

const pad = (n: number, length = 2) => String(n).padStart(length, "0");

/** A stored instant as a time input shows it: in the reader's time zone. Other text stays. */
export function localTime(value: string): string {
  const m = STORED_TIME.exec(value.trim());
  if (!m) return value;
  const zone = m[4] ? `${m[4]}:${m[5] ?? "00"}` : "Z";
  const date = new Date(`${m[1]}T${m[2] ?? "00:00"}${zone}`);
  if (Number.isNaN(date.getTime())) return value;
  const ms = date.getMilliseconds();
  return (
    `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    (ms > 0 ? `.${pad(ms, 3)}` : "")
  );
}

/** What a time input holds, as the instant to store ("…Z"); null for anything else. */
export function instantOfLocal(text: string): string | null {
  const trimmed = text.trim();
  if (!TYPED_TIME.test(trimmed)) return null;
  const date = new Date(trimmed);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().replace(".000Z", "Z");
}

/** "Asia/Jakarta": the zone the browser shows times in. */
export const readerTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** "2026-12-26 08:00": a stored instant as people read it, in the reader's time zone. */
function shownTime(value: string): string {
  const local = localTime(value);
  return local === value && !STORED_TIME.test(value.trim())
    ? value
    : local.replace("T", " ").replace(/^(\S+ \d{2}:\d{2}):00$/, "$1");
}

/**
 * A rule in words, as describeRowRule says it, with the times of columns that have a zone
 * in the reader's own, as the builder shows them. The zone is said once, at the end.
 */
export function ruleInWords(rule: RowRule, attributes: readonly RuleAttribute[]): string {
  let zoned = false;
  const zonedColumn = (name: string) => kindOf(attributes, name) === "timestamptz";
  const shown = <T>(value: T): T | string => {
    if (typeof value !== "string") return value;
    const text = shownTime(value);
    if (text !== value) zoned = true;
    return text;
  };
  const local = (r: RowRule): RowRule => {
    if ("all" in r) return { all: r.all.map(local) } as RowRule;
    if ("any" in r) return { any: r.any.map(local) } as RowRule;
    if ("not" in r) return { not: local(r.not) };
    if (r.op === "intersects" || r.op === "contains" || !zonedColumn(r.attr)) return r;
    if (r.op === "in" || r.op === "not_in") return { ...r, values: r.values.map(shown) } as RowRule;
    return "value" in r ? { ...r, value: shown(r.value) } : r;
  };
  const words = describeRowRule(local(rule));
  return zoned ? `${words} (times in ${readerTimeZone()})` : words;
}

function toNode(rule: RowRule, attributes: readonly RuleAttribute[]): NodeDraft {
  const toNodes = (rules: readonly RowRule[]) => rules.map((item) => toNode(item, attributes));
  if ("all" in rule) return { ...newGroup(toNodes(rule.all)), mode: "all" };
  if ("any" in rule) return { ...newGroup(toNodes(rule.any)), mode: "any" };
  if ("not" in rule) {
    const inner = toNode(rule.not, attributes);
    return inner.kind === "group" && !inner.not
      ? { ...inner, not: true }
      : { ...newGroup([inner]), not: true };
  }
  if (rule.op === "intersects") {
    return { kind: "area", id: newId(), text: JSON.stringify(rule.geometry) };
  }
  const base = { kind: "condition" as const, id: newId(), attr: rule.attr, op: rule.op };
  if (rule.op === "in" || rule.op === "not_in") {
    return { ...base, value: rule.values.map(scalarText).join(", ") };
  }
  if ("value" in rule) {
    const text = scalarText(rule.value);
    const zoned = rule.op !== "contains" && kindOf(attributes, rule.attr) === "timestamptz";
    return { ...base, value: zoned ? localTime(text) : text };
  }
  return { ...base, value: "" };
}

/**
 * The builder's model of a stored rule. The root is always a group. A time with
 * a zone is shown in the reader's own, which needs the layer's attributes.
 */
export function ruleToDraft(rule: RowRule, attributes: readonly RuleAttribute[] = []): GroupDraft {
  const node = toNode(rule, attributes);
  return node.kind === "group" ? node : newGroup([node]);
}

// ---------------------------------------------------------------------------
// Draft → rule

/** A typed value as the constant its kind needs; left as text when it does not parse, so the validator says why. */
export function parseValue(kind: AttributeKind, text: string): unknown {
  const trimmed = text.trim();
  switch (kind) {
    case "number": {
      if (trimmed === "") return trimmed;
      const number = Number(trimmed);
      return Number.isFinite(number) ? number : trimmed;
    }
    case "boolean":
      return trimmed === "true" ? true : trimmed === "false" ? false : trimmed;
    case "text":
      return text;
    default:
      return trimmed;
  }
}

/** "a, b, c" → ["a", "b", "c"], without empty entries. */
export const splitList = (text: string) =>
  text
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");

/**
 * The geometry in pasted GeoJSON: a Polygon or MultiPolygon as is, or the one
 * a Feature, or a FeatureCollection with a single feature, holds. Anything else
 * is an error message.
 */
export function unwrapGeoJson(text: string): { geometry: unknown } | { error: string } {
  if (text.trim() === "") return { error: "Paste a GeoJSON polygon." };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { error: "This is not valid JSON." };
  }
  const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  if (isObject(value) && value.type === "FeatureCollection") {
    const features = Array.isArray(value.features) ? value.features : [];
    if (features.length !== 1) {
      return { error: "A FeatureCollection must hold exactly one feature." };
    }
    value = features[0];
  }
  if (isObject(value) && value.type === "Feature") value = value.geometry;
  if (!isObject(value) || (value.type !== "Polygon" && value.type !== "MultiPolygon")) {
    return { error: "Paste a Polygon or MultiPolygon, or a feature holding one." };
  }
  return { geometry: { type: value.type, coordinates: value.coordinates } };
}

const join = (path: string, key: string | number) =>
  typeof key === "number" ? `${path}[${key}]` : path ? `${path}.${key}` : key;

export interface DraftRule {
  /** The rule to validate and send. */
  rule: unknown;
  /** Each node's path in the rule, as the validator reports them. */
  paths: Map<string, string>;
  /** Problems found before validation (GeoJSON that does not parse), by node id. */
  local: Map<string, string>;
}

export function draftToRule(root: GroupDraft, attributes: readonly RuleAttribute[]): DraftRule {
  const paths = new Map<string, string>();
  const local = new Map<string, string>();

  const build = (node: NodeDraft, path: string): unknown => {
    paths.set(node.id, path);
    if (node.kind === "group") {
      const inner = node.not ? join(path, "not") : path;
      const items = node.items.map((item, i) => build(item, join(join(inner, node.mode), i)));
      const group = { [node.mode]: items };
      return node.not ? { not: group } : group;
    }
    if (node.kind === "area") {
      const parsed = unwrapGeoJson(node.text);
      if ("error" in parsed) {
        local.set(node.id, parsed.error);
        return { op: "intersects", geometry: null };
      }
      return { op: "intersects", geometry: parsed.geometry };
    }
    const kind = kindOf(attributes, node.attr);
    if (takesNoValue(node.op)) return { attr: node.attr, op: node.op };
    if (takesList(node.op)) {
      return {
        attr: node.attr,
        op: node.op,
        values: splitList(node.value).map((part) => parseValue(kind, part)),
      };
    }
    if (node.op === "contains") return { attr: node.attr, op: node.op, value: node.value };
    // Typed in the reader's time zone; the rule names the instant.
    const instant = kind === "timestamptz" ? instantOfLocal(node.value) : null;
    return { attr: node.attr, op: node.op, value: instant ?? parseValue(kind, node.value) };
  };

  return { rule: build(root, ""), paths, local };
}

// ---------------------------------------------------------------------------
// Errors by node

const within = (errorPath: string, nodePath: string) =>
  nodePath === "" ||
  errorPath === nodePath ||
  errorPath.startsWith(`${nodePath}.`) ||
  errorPath.startsWith(`${nodePath}[`);

/** "value" → "Value", "values[2]" → "Value 3", "attr" → "Attribute". */
function fieldLabel(rest: string): string {
  const field = rest.replace(/^\./, "");
  if (field === "") return "";
  const item = /^values\[(\d+)\]/.exec(field);
  if (item) return `Value ${Number(item[1]) + 1}`;
  if (field.startsWith("values")) return "Values";
  if (field.startsWith("value")) return "Value";
  if (field.startsWith("attr")) return "Attribute";
  if (field.startsWith("op")) return "Operator";
  if (field.startsWith("geometry")) return "Area";
  if (/^(all|any|not)/.test(field)) return "Group";
  return field;
}

/**
 * Puts each error on the node with the longest path that contains it, as a
 * sentence ("Value must be a number"). Errors on the rule as a whole (limits)
 * go on the root group.
 */
export function errorsByNode(
  errors: readonly RowRuleError[],
  paths: Map<string, string>,
): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const error of errors) {
    let best: { id: string; path: string } | null = null;
    for (const [id, path] of paths) {
      if (within(error.path, path) && (best === null || path.length > best.path.length)) {
        best = { id, path };
      }
    }
    if (!best) continue;
    const label = fieldLabel(error.path.slice(best.path.length));
    const text = label ? `${label} ${error.message}` : `This ${error.message}`;
    result.set(best.id, [...(result.get(best.id) ?? []), text]);
  }
  return result;
}

export interface CheckedDraft {
  /** The rule to send; valid only when `ok`. */
  rule: unknown;
  ok: boolean;
  /** The valid rule, for describing it in words. */
  valid: RowRule | null;
  /** Error sentences by node id. */
  errors: Map<string, string[]>;
  paths: Map<string, string>;
}

/** Builds the rule from the draft and validates it as the server will. */
export function checkDraft(root: GroupDraft, attributes: readonly RuleAttribute[]): CheckedDraft {
  const built = draftToRule(root, attributes);
  const check = validateRowRule(built.rule, attributes);
  const errors = check.ok ? new Map<string, string[]>() : errorsByNode(check.errors, built.paths);
  // A paste that is not GeoJSON says so, instead of the validator's "must be a polygon".
  for (const [id, message] of built.local) errors.set(id, [message]);
  const ok = check.ok && built.local.size === 0;
  return {
    rule: built.rule,
    ok,
    valid: ok && check.ok ? check.rule : null,
    errors,
    paths: built.paths,
  };
}

// ---------------------------------------------------------------------------
// Editing helpers

/** The tree with `id` replaced by `update(node)`. */
export function updateNode(
  root: GroupDraft,
  id: string,
  update: (node: NodeDraft) => NodeDraft,
): GroupDraft {
  const visit = (node: NodeDraft): NodeDraft => {
    if (node.id === id) return update(node);
    if (node.kind !== "group") return node;
    return { ...node, items: node.items.map(visit) };
  };
  return visit(root) as GroupDraft;
}

/** The tree without `id` (the root cannot be removed). */
export function removeNode(root: GroupDraft, id: string): GroupDraft {
  const visit = (node: GroupDraft): GroupDraft => ({
    ...node,
    items: node.items
      .filter((item) => item.id !== id)
      .map((item) => (item.kind === "group" ? visit(item) : item)),
  });
  return visit(root);
}

/** A condition moved to another attribute keeps its operator only where it still applies. */
export function withAttribute(
  node: ConditionDraft,
  attr: string,
  attributes: readonly RuleAttribute[],
): ConditionDraft {
  const kind = kindOf(attributes, attr);
  const ops = operatorsFor(kind);
  const op = ops.includes(node.op) ? node.op : (ops[0] ?? "is_null");
  const value =
    kind === "boolean" ? "true" : kindOf(attributes, node.attr) === kind ? node.value : "";
  return { ...node, attr, op, value };
}
