/**
 * The filters of the Data tab, the Export dialog and a map's layer (D-163, D-175): chips, each one
 * condition on one attribute, matched all together or any of them. They become
 * one rule in the row-rule language, which the item API, the count and an export
 * all take. Values are kept as typed. A chip without a complete value filters
 * nothing; a complete one that does not fit its attribute says why, from
 * `validateRowRule`, and is left out of the rule.
 */
import {
  type AttributeKind,
  operatorsFor,
  type RowRule,
  type RuleAttribute,
  validateRowRule,
} from "@karta/job-types/row-rule";
import {
  errorsByNode,
  kindOf,
  newId,
  OP_LABEL,
  parseValue,
  splitList,
  takesList,
  takesNoValue,
} from "../permissions/ruleDraft.ts";
import { canonicalJson } from "../styles/spec.ts";

export type ChipOp =
  "eq" | "ne" | "contains" | "in" | "gt" | "lt" | "between" | "is_null" | "not_null";

export interface Chip {
  id: string;
  attr: string;
  op: ChipOp;
  /** As typed; a comma list for `in`, "true"/"false" for booleans, local time for timestamptz. */
  value: string;
  /** The upper end of `between`. */
  to?: string;
}

export interface Filters {
  match: "all" | "any";
  chips: Chip[];
}

export const NO_FILTERS: Filters = { match: "all", chips: [] };

const CHIP_OPS: readonly Exclude<ChipOp, "between">[] = [
  "contains",
  "eq",
  "ne",
  "in",
  "gt",
  "lt",
  "is_null",
  "not_null",
];

/** The operators a chip offers for a kind of attribute; the first is a new chip's. */
export function chipOps(kind: AttributeKind): ChipOp[] {
  const allowed = operatorsFor(kind);
  return CHIP_OPS.filter((op) => allowed.includes(op)).flatMap<ChipOp>((op) =>
    op === "lt" ? [op, "between"] : [op],
  );
}

const isTime = (kind: AttributeKind) =>
  kind === "date" || kind === "timestamp" || kind === "timestamptz";

export function chipOpLabel(op: ChipOp, kind: AttributeKind): string {
  switch (op) {
    case "between":
      return "is between";
    case "gt":
      return isTime(kind) ? "is after" : "is more than";
    case "lt":
      return isTime(kind) ? "is before" : "is less than";
    default:
      return OP_LABEL[op];
  }
}

export const chipTakesNoValue = (op: ChipOp) => op !== "between" && takesNoValue(op);
export const chipTakesList = (op: ChipOp) => op !== "between" && takesList(op);

export function newChip(attribute: RuleAttribute): Chip {
  const op = chipOps(kindOf([attribute], attribute.name))[0] ?? "is_null";
  return { id: newId(), attr: attribute.name, op, value: "" };
}

export const withoutChip = (filters: Filters, id: string): Filters => ({
  ...filters,
  chips: filters.chips.filter((chip) => chip.id !== id),
});

/** Whether the chip has every value its operator needs. */
export function isComplete(chip: Chip): boolean {
  if (chipTakesNoValue(chip.op)) return true;
  if (chipTakesList(chip.op)) return splitList(chip.value).length > 0;
  if (chip.op === "between" && !chip.to?.trim()) return false;
  return chip.value.trim() !== "";
}

/** The digits and power of ten of a decimal number, so two spellings compare; null when it is none. */
function decimalParts(text: string): string | null {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text);
  if (!match || !(match[2] || match[3])) return null;
  const [, sign, whole = "", fraction = "", power = "0"] = match;
  const digits = `${whole}${fraction}`.replace(/^0+/, "");
  if (digits === "") return "0";
  const kept = digits.replace(/0+$/, "");
  const exponent = Number(power) - fraction.length + (digits.length - kept.length);
  return `${sign === "-" ? "-" : ""}${kept}e${exponent}`;
}

type Constant = { value: unknown } | { error: string };

function constant(kind: AttributeKind, text: string): Constant {
  const trimmed = text.trim();
  if (kind === "number") {
    const parts = decimalParts(trimmed);
    const number = Number(trimmed);
    if (parts === null || !Number.isFinite(number)) return { error: "Value must be a number" };
    // A rule's numbers are JSON numbers: past 2^53, or with too many digits, one
    // would quietly become another number and find the wrong rows.
    if (decimalParts(String(number)) !== parts) {
      return { error: "Value has too many digits to be matched exactly" };
    }
    return { value: number };
  }
  if (kind === "timestamptz" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(trimmed)) {
    // The input is in the reader's time zone; the rule names the instant.
    const date = new Date(trimmed);
    if (!Number.isNaN(date.getTime())) {
      return { value: date.toISOString().replace(".000Z", "Z") };
    }
  }
  return { value: parseValue(kind, trimmed) };
}

/** A complete chip as a condition, or why it cannot be one. */
function chipRule(
  chip: Chip,
  attributes: readonly RuleAttribute[],
): { rule: RowRule } | { error: string } {
  const kind = kindOf(attributes, chip.attr);
  const { attr, op } = chip;
  let rule: unknown;
  if (op === "between") {
    const from = constant(kind, chip.value);
    const to = constant(kind, chip.to ?? "");
    if ("error" in from) return from;
    if ("error" in to) return to;
    rule = {
      all: [
        { attr, op: "ge", value: from.value },
        { attr, op: "le", value: to.value },
      ],
    };
    const problem = firstProblem(rule, attributes, ["all[0]", "all[1]"]);
    if (problem) return { error: problem };
    if ((from.value as number | string) > (to.value as number | string)) {
      return { error: "The first value must not be above the second" };
    }
    return { rule: rule as RowRule };
  }
  if (takesNoValue(op)) {
    rule = { attr, op };
  } else if (takesList(op)) {
    const values: unknown[] = [];
    for (const part of splitList(chip.value)) {
      const item = constant(kind, part);
      if ("error" in item) return { error: `“${part}”: ${item.error}` };
      values.push(item.value);
    }
    rule = { attr, op, values };
  } else {
    const item = constant(kind, chip.value);
    if ("error" in item) return item;
    rule = { attr, op, value: item.value };
  }
  const problem = firstProblem(rule, attributes, [""]);
  return problem ? { error: problem } : { rule: rule as RowRule };
}

/** The validator's first problem as a sentence; `paths` are the conditions in the rule. */
function firstProblem(
  rule: unknown,
  attributes: readonly RuleAttribute[],
  paths: string[],
): string | null {
  const check = validateRowRule(rule, attributes);
  if (check.ok) return null;
  const errors = errorsByNode(check.errors, new Map(paths.map((path) => [path || "root", path])));
  return [...errors.values()][0]?.[0] ?? "This filter does not fit the attribute";
}

/** The filters after a field was renamed (D-178). */
export function renameInFilters(filters: Filters, from: string, to: string): Filters {
  if (!filters.chips.some((chip) => chip.attr === from)) return filters;
  return {
    ...filters,
    chips: filters.chips.map((chip) => (chip.attr === from ? { ...chip, attr: to } : chip)),
  };
}

export interface FilterRule {
  /** What to ask for; null when nothing filters. */
  rule: RowRule | null;
  /** Why a complete chip is not in the rule, by chip id. */
  errors: Map<string, string>;
  /** A problem with the filters as a whole (too many conditions). */
  problem: string | null;
}

/** The rule the chips make. `attributes` are the layer's, without the geometry. */
export function filterRule(filters: Filters, attributes: readonly RuleAttribute[]): FilterRule {
  const errors = new Map<string, string>();
  const rules: RowRule[] = [];
  for (const chip of filters.chips) {
    if (!isComplete(chip)) continue;
    const built = chipRule(chip, attributes);
    if ("error" in built) errors.set(chip.id, `${built.error}.`);
    else rules.push(built.rule);
  }
  const [first, ...rest] = rules;
  if (!first) return { rule: null, errors, problem: null };
  if (rest.length === 0) return { rule: first, errors, problem: null };
  const rule: RowRule =
    filters.match === "any" ? { any: [first, ...rest] } : { all: [first, ...rest] };
  const check = validateRowRule(rule, attributes);
  if (check.ok) return { rule, errors, problem: null };
  const message = check.errors[0]?.message ?? "are not valid";
  return { rule: null, errors, problem: `Too many filters: the filter ${message}.` };
}

const pad = (n: number, length = 2) => String(n).padStart(length, "0");

/** An instant as the time inputs show it: in the reader's time zone. */
function localTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const ms = date.getMilliseconds();
  return (
    `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    (ms > 0 ? `.${pad(ms, 3)}` : "")
  );
}

/**
 * The chips that make a stored rule (a map layer's filter, D-175), or null for one
 * that chips can't say: nested groups, an area, a value a comma list would split.
 * A condition that no longer suits the layer keeps its chip, which says why.
 */
export function filtersOf(rule: RowRule, attributes: readonly RuleAttribute[]): Filters | null {
  const text = (attr: string, value: unknown) =>
    typeof value === "string" && kindOf(attributes, attr) === "timestamptz"
      ? localTime(value)
      : String(value);
  const chipOf = (node: RowRule): Chip | null => {
    if ("all" in node) {
      const [from, to] = node.all;
      if (node.all.length !== 2 || !from || !to || !("attr" in from) || !("attr" in to)) {
        return null;
      }
      if (from.op !== "ge" || to.op !== "le" || from.attr !== to.attr) return null;
      return {
        id: newId(),
        attr: from.attr,
        op: "between",
        value: text(from.attr, from.value),
        to: text(to.attr, to.value),
      };
    }
    if (!("attr" in node)) return null;
    const op = CHIP_OPS.find((item) => item === node.op);
    if (!op) return null;
    const value =
      "values" in node
        ? node.values.map((item) => text(node.attr, item)).join(", ")
        : "value" in node
          ? text(node.attr, node.value)
          : "";
    return { id: newId(), attr: node.attr, op, value };
  };

  const whole = chipOf(rule);
  const nodes = whole ? [] : "all" in rule ? rule.all : "any" in rule ? rule.any : null;
  if (nodes === null) return null;
  const chips = whole ? [whole] : nodes.map(chipOf);
  if (!chips.every((chip) => chip !== null)) return null;
  const filters: Filters = { match: "any" in rule ? "any" : "all", chips };
  // Chips that would make another rule must not stand for this one.
  const same =
    !validateRowRule(rule, attributes).ok ||
    canonicalJson(filterRule(filters, attributes).rule) === canonicalJson(rule);
  return same ? filters : null;
}

/** How many conditions a rule has, counted as its chips where it has them. */
export function conditionCount(rule: RowRule, attributes: readonly RuleAttribute[]): number {
  const leaves = (node: RowRule): number => {
    if ("all" in node) return node.all.reduce((sum, item) => sum + leaves(item), 0);
    if ("any" in node) return node.any.reduce((sum, item) => sum + leaves(item), 0);
    return "not" in node ? leaves(node.not) : 1;
  };
  return filtersOf(rule, attributes)?.chips.length ?? leaves(rule);
}

/** The attributes a rule names, without repeats. */
export function ruleAttributes(rule: RowRule): string[] {
  const visit = (node: RowRule): string[] => {
    if ("all" in node) return node.all.flatMap(visit);
    if ("any" in node) return node.any.flatMap(visit);
    if ("not" in node) return visit(node.not);
    return "attr" in node ? [node.attr] : [];
  };
  return [...new Set(visit(rule))];
}
