/**
 * The Fields section's model (D-158): one row per attribute in display order, and
 * the list the API stores. The stored list says "these first, in this order, then
 * the rest as in the table", so the rows after the last one that has a setting or
 * was moved are left out; those before it are kept, by name only when nothing is
 * set, since dropping one would move it.
 */
import type { FieldFormat, Layer, LayerField } from "../api/types.ts";
import type { FieldKind, FieldView } from "../fields/format.ts";
import { fieldViews } from "../fields/layerFields.ts";

export type DateStyle = NonNullable<FieldFormat["date"]>;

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
  display: "link" | "image" | "";
}

type FieldsOf = Pick<Layer, "attributes" | "fields" | "geometryColumn">;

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
      display: (field.kind === "text" ? field.display : undefined) ?? "",
    };
  });
}

/** Every attribute as it is without settings, in table order. */
export const defaultRows = (layer: FieldsOf) => toRows({ ...layer, fields: [] });

/**
 * Unsaved rows against the layer as it is now: a column that is gone goes, and a
 * new one joins at the end with what is saved for it, so that a save never clears
 * settings it has not seen (Refresh and field changes happen while the section is open).
 */
export function reconcile(rows: FieldRow[], layer: FieldsOf): FieldRow[] {
  const current = defaultRows(layer);
  const byName = new Map(current.map((row) => [row.name, row]));
  const known = new Set(rows.map((row) => row.name));
  return [
    ...rows.flatMap((row) => {
      const now = byName.get(row.name);
      if (!now) return [];
      return now.type === row.type ? [row] : [{ ...row, type: now.type, kind: now.kind }];
    }),
    ...toRows(layer).filter((row) => !known.has(row.name)),
  ];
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

/** A row as the API stores it: only what is set and suits the type. */
export function toField(row: FieldRow): LayerField {
  const format: FieldFormat = {};
  if (row.kind === "number") {
    if (row.decimals !== null) format.decimals = row.decimals;
    if (row.thousands) format.thousands = true;
    if (row.prefix.trim() !== "") format.prefix = row.prefix;
    if (row.suffix.trim() !== "") format.suffix = row.suffix;
  } else if (isDateKind(row.kind) && row.date) format.date = row.date;
  return {
    name: row.name,
    ...(row.label.trim() && { label: row.label.trim() }),
    ...(row.description.trim() && { description: row.description.trim() }),
    ...(!row.popup && { popup: false }),
    ...(Object.keys(format).length > 0 && { format }),
    ...(row.kind === "text" && row.display && { display: row.display }),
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
