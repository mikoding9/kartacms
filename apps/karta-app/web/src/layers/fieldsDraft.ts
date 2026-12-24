/**
 * The Fields section's model (D-158): one row per attribute in display order, and
 * the list the API stores. The stored list says "these first, in this order, then
 * the rest as in the table", so the rows after the last one that has a setting or
 * was moved are left out; those before it are kept, by name only when nothing is
 * set, since dropping one would move it.
 */
import { type FieldDisplay, isWholeNumber } from "@karta/job-types/field-display";
import { exactNumber, type FieldRules, ruleApplies } from "@karta/job-types/form-rules";
import type { FieldFormat, Layer, LayerField } from "../api/types.ts";
import type { FieldKind, FieldView } from "../fields/format.ts";
import { fieldViews } from "../fields/layerFields.ts";

export type DateStyle = NonNullable<FieldFormat["date"]>;

/** A field's rules (D-180) as they are typed: numbers and dates as text, "" for none. */
export interface RulesDraft {
  required: boolean;
  choices: { value: string; label: string }[];
  min: string;
  max: string;
  maxLength: string;
  default: string;
}

export interface FieldRow {
  name: string;
  /** The column's type in the database, e.g. "numeric(10,2)". */
  type: string;
  kind: FieldKind;
  label: string;
  description: string;
  popup: boolean;
  decimals: number | null;
  thousands: boolean;
  prefix: string;
  suffix: string;
  date: DateStyle | "";
  display: FieldDisplay | "";
  /** The address for a link or an image (D-188); "" for none. */
  template: string;
  rules: RulesDraft;
}

type FieldsOf = Pick<Layer, "attributes" | "fields" | "geometryColumn"> &
  Partial<Pick<Layer, "effectiveFeatureId">>;

const textOf = (value: string | number | boolean | undefined) =>
  value === undefined ? "" : String(value);

export const toRulesDraft = (rules: FieldRules = {}): RulesDraft => ({
  required: rules.required === true,
  choices: (rules.choices ?? []).map(({ value, label }) => ({
    value: String(value),
    label: label ?? "",
  })),
  min: textOf(rules.min),
  max: textOf(rules.max),
  maxLength: textOf(rules.maxLength),
  default: textOf(rules.default),
});

/** The rules as the API stores them, right or not (`rulesProblem` says); undefined for none. */
export function toRules(kind: FieldKind, draft: RulesDraft): FieldRules | undefined {
  const value = (text: string) => (kind === "number" ? exactNumber(text) : text.trim());
  const has = (rule: keyof FieldRules, text: string) =>
    ruleApplies(kind, rule) && text.trim() !== "";
  const choices = ruleApplies(kind, "choices")
    ? draft.choices
        .filter((choice) => choice.value.trim() !== "" || choice.label.trim() !== "")
        .map((choice) => ({
          value: value(choice.value),
          ...(choice.label.trim() && { label: choice.label.trim() }),
        }))
    : [];
  const rules: FieldRules = {
    ...(draft.required && { required: true as const }),
    ...(choices.length > 0 && { choices }),
    ...(has("min", draft.min) && { min: value(draft.min) }),
    ...(has("max", draft.max) && { max: value(draft.max) }),
    ...(has("maxLength", draft.maxLength) && { maxLength: Number(draft.maxLength) }),
    ...(has("default", draft.default) && {
      default: kind === "boolean" ? draft.default === "true" : value(draft.default),
    }),
  };
  return Object.keys(rules).length > 0 ? rules : undefined;
}

export const isDateKind = (kind: FieldKind) =>
  kind === "date" || kind === "timestamp" || kind === "timestamptz";

/** The layer's rows. A setting that no longer suits the column's type is left out. */
export function toRows(layer: FieldsOf): FieldRow[] {
  const types = new Map(layer.attributes.map((attribute) => [attribute.name, attribute.type]));
  return fieldViews(layer).map((field) => {
    const number = field.kind === "number" ? field.format : undefined;
    return {
      name: field.name,
      type: types.get(field.name) ?? "",
      kind: field.kind,
      label: field.label ?? "",
      description: field.description ?? "",
      popup: field.popup !== false,
      decimals: number?.decimals ?? null,
      thousands: number?.thousands === true,
      prefix: number?.prefix ?? "",
      suffix: number?.suffix ?? "",
      date: (isDateKind(field.kind) ? field.format?.date : undefined) ?? "",
      display: field.display ?? "",
      template: field.template ?? "",
      // The feature id is never edited, so it has none.
      rules: toRulesDraft(field.name === layer.effectiveFeatureId ? undefined : field.rules),
    };
  });
}

/** Every attribute as it is without settings, in table order. */
export const defaultRows = (layer: FieldsOf) => toRows({ ...layer, fields: [] });

/** Unsaved rows, and the saved ones they were made from: the difference is what was edited. */
export interface FieldsDraft {
  rows: FieldRow[];
  base: FieldRow[];
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const byName = (rows: FieldRow[]) => new Map(rows.map((row) => [row.name, row]));
/** The names of `rows` that `others` have too, in order. */
const orderIn = (rows: FieldRow[], others: FieldRow[]) => {
  const names = byName(others);
  return rows.filter((row) => names.has(row.name)).map((row) => row.name);
};
const isMoved = ({ rows, base }: FieldsDraft) => !same(orderIn(rows, base), orderIn(base, rows));
const settingsOf = (row: FieldRow) =>
  (Object.keys(row) as (keyof FieldRow)[]).filter(
    (key) => key !== "name" && key !== "type" && key !== "kind",
  );

/**
 * A draft against the layer as it is now: what was edited stays, everything else is
 * what is saved now, so that a save never undoes what someone else changed meanwhile.
 * A column that is gone goes, and a new one joins (Refresh and field changes happen
 * while the section is open).
 */
export function reconcile(draft: FieldsDraft, layer: FieldsOf): FieldRow[] {
  const saved = toRows(layer);
  const edited = byName(draft.rows);
  const base = byName(draft.base);
  const merged = saved.map((now) => {
    const row = edited.get(now.name);
    if (!row) return now;
    const was = base.get(now.name);
    const own = settingsOf(row).filter((key) => !was || !same(row[key], was[key]));
    return own.length === 0
      ? now
      : { ...now, ...Object.fromEntries(own.map((key) => [key, row[key]])) };
  });
  if (!isMoved(draft)) return merged;
  const now = byName(merged);
  return [
    ...draft.rows.flatMap((row) => now.get(row.name) ?? []),
    ...merged.filter((row) => !edited.has(row.name)),
  ];
}

/** Whether something edited here was saved with another value meanwhile. */
export function isContested(draft: FieldsDraft, layer: FieldsOf): boolean {
  const saved = toRows(layer);
  const edited = byName(draft.rows);
  const base = byName(draft.base);
  const differs = (a: unknown, b: unknown, c: unknown) => !same(a, b) && !same(b, c) && !same(a, c);
  return (
    saved.some((now) => {
      const row = edited.get(now.name);
      const was = base.get(now.name);
      return row && was && settingsOf(row).some((key) => differs(row[key], was[key], now[key]));
    }) ||
    (isMoved(draft) &&
      !same(orderIn(draft.base, saved), orderIn(saved, draft.base)) &&
      !same(orderIn(draft.rows, saved), orderIn(saved, draft.rows)))
  );
}

/**
 * The draft with `rows`, made from what is saved now. Rows the layer no longer has
 * stay in it: a rename may be about to claim them.
 */
export function redraft(
  rows: FieldRow[],
  layer: FieldsOf,
  before: FieldsDraft | null,
): FieldsDraft {
  const saved = toRows(layer);
  const names = byName(saved);
  const gone = (list: FieldRow[] = []) => list.filter((row) => !names.has(row.name));
  return { rows: [...rows, ...gone(before?.rows)], base: [...saved, ...gone(before?.base)] };
}

/**
 * Unsaved rows after a field was renamed (D-178): what was typed moves to the new
 * name. A row that already joined under the new name gives way to it.
 */
export function renameRow(rows: FieldRow[], from: string, to: string): FieldRow[] {
  const old = rows.find((row) => row.name === from);
  if (!old) return rows;
  const renamed = { ...old, name: to };
  return rows.some((row) => row.name === to)
    ? rows.flatMap((row) => (row === old ? [] : row.name === to ? [renamed] : [row]))
    : rows.map((row) => (row === old ? renamed : row));
}

/** Whether the field can be shown as something else than its value. */
export const takesDisplay = (row: Pick<FieldRow, "kind" | "type">) =>
  row.kind === "text" || isWholeNumber(row.type);

export const takesAddress = (row: FieldRow) =>
  takesDisplay(row) && (row.display === "link" || row.display === "image");

/** Right or not: `displayProblem` says. */
function toDisplay(row: FieldRow): Pick<LayerField, "display" | "template"> {
  if (!takesDisplay(row) || !row.display) return {};
  const template = takesAddress(row) ? row.template.trim() : "";
  return { display: row.display, ...(template && { template }) };
}

/** A row as the API stores it: only what is set and suits the type. */
export function toField(row: FieldRow): LayerField {
  const format: FieldFormat = {};
  if (row.kind === "number") {
    if (row.decimals !== null) format.decimals = row.decimals;
    if (row.thousands) format.thousands = true;
    if (row.prefix.trim() !== "") format.prefix = row.prefix;
    if (row.suffix.trim() !== "") format.suffix = row.suffix;
  } else if (isDateKind(row.kind) && row.date) format.date = row.date;
  const rules = toRules(row.kind, row.rules);
  return {
    name: row.name,
    ...(row.label.trim() && { label: row.label.trim() }),
    ...(row.description.trim() && { description: row.description.trim() }),
    ...(!row.popup && { popup: false }),
    ...(Object.keys(format).length > 0 && { format }),
    ...toDisplay(row),
    ...(rules && { rules }),
  };
}

const isPlain = (field: LayerField) => Object.keys(field).length === 1;

export function toFields(rows: FieldRow[], layer: FieldsOf): LayerField[] {
  const position = new Map(layer.attributes.map((attribute, index) => [attribute.name, index]));
  const at = (field: LayerField) => position.get(field.name) ?? 0;
  const fields = rows.map(toField);
  let end = fields.length;
  while (end > 0) {
    const field = fields[end - 1] as LayerField;
    const next = fields[end];
    if (!isPlain(field) || (next && at(field) > at(next))) break;
    end -= 1;
  }
  return fields.slice(0, end);
}

/** For the preview: the rows as the popup reads them. */
export const toViews = (rows: FieldRow[]): FieldView[] =>
  rows.map((row) => ({ ...toField(row), kind: row.kind }));

export function moveRow(rows: FieldRow[], name: string, to: number): FieldRow[] {
  const from = rows.findIndex((row) => row.name === name);
  if (from < 0 || from === to) return rows;
  const next = [...rows];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved as FieldRow);
  return next;
}
