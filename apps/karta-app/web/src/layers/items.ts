/**
 * Helpers for the Data tab (D-090): which filter each column offers, the item API's
 * query string, and how a cell's value is shown. Then the feature form's fields
 * (D-129): which input each attribute gets, how a value becomes the text in it,
 * and how the text goes back to a JSON value for the item API. PostgreSQL checks
 * the value itself (D-125); the form only catches what an input can tell at once,
 * such as "abc" in an integer.
 */
import { type AttributeKind, attributeKind } from "@karta/job-types/row-rule";
import type { LayerAttribute } from "../api/types.ts";

export const PAGE_SIZE = 50;

/** `eq` for every filterable kind; text also has `contains`. */
export type FilterOp = "eq" | "contains";

export interface ColumnFilter {
  op: FilterOp;
  value: string;
}

export type Filters = Record<string, ColumnFilter>;

/** The input a column's filter uses, or null when its kind cannot be filtered (JSON, arrays…). */
export type FilterInput = "text" | "number" | "boolean" | "date" | "timestamp" | "uuid";

export function filterInput(attribute: LayerAttribute): FilterInput | null {
  const kind: AttributeKind = attributeKind(attribute.type);
  switch (kind) {
    case "text":
      return "text";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "date":
      return "date";
    case "timestamp":
    case "timestamptz":
      return "timestamp";
    case "uuid":
      return "uuid";
    default:
      return null;
  }
}

/** The filters that have a value, trimmed. */
export function activeFilters(filters: Filters): Filters {
  const result: Filters = {};
  for (const [name, filter] of Object.entries(filters)) {
    const value = filter.value.trim();
    if (value !== "") result[name] = { op: filter.op, value };
  }
  return result;
}

/** `eq.<attr>=…&contains.<attr>=…`, in a stable order. */
export function filterParams(filters: Filters): URLSearchParams {
  const params = new URLSearchParams();
  for (const name of Object.keys(filters).sort()) {
    const filter = filters[name];
    if (filter) params.append(`${filter.op}.${name}`, filter.value);
  }
  return params;
}

/** A view box for the item API: [west, south, east, north], rounded so a tiny pan reuses the URL. */
export type ViewBox = [number, number, number, number];

export function bboxParam(box: ViewBox): string {
  return box.map((value) => Number(value.toFixed(5))).join(",");
}

export function itemsUrl(
  layerId: string,
  filters: Filters,
  cursor: string | null,
  bbox: ViewBox | null = null,
): string {
  const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (cursor) params.set("cursor", cursor);
  for (const [key, value] of filterParams(filters)) params.append(key, value);
  if (bbox) params.set("bbox", bboxParam(bbox));
  return `/api/layers/${encodeURIComponent(layerId)}/items?${params}`;
}

export function countUrl(layerId: string, filters: Filters, bbox: ViewBox | null = null): string {
  const params = filterParams(filters);
  if (bbox) params.set("bbox", bboxParam(bbox));
  const query = params.toString();
  return `/api/layers/${encodeURIComponent(layerId)}/items/count${query ? `?${query}` : ""}`;
}

export function filterLabel(name: string, filter: ColumnFilter): string {
  return filter.op === "contains"
    ? `${name} contains “${filter.value}”`
    : `${name} = ${filter.value}`;
}

export const TEXT_LIMIT = 80;
const JSON_LIMIT = 60;

/**
 * A cell's text: null is `null` (shown muted), JSON and arrays are serialised, and
 * long values are cut with `…`. `full` is set when the text was cut, for a tooltip.
 */
export function formatCell(value: unknown): { text: string; full?: string; isNull?: true } {
  if (value === null || value === undefined) return { text: "null", isNull: true };
  if (typeof value === "number") return formatNumber(value);
  if (typeof value === "object") return cut(JSON.stringify(value), JSON_LIMIT);
  return cut(String(value), TEXT_LIMIT);
}

/** Up to six decimals (D-153): 0.992156862745098 shows as 0.992157, with the full value kept. */
export function formatNumber(value: number): { text: string; full?: string } {
  const full = String(value);
  if (!Number.isFinite(value) || Number.isInteger(value)) return { text: full };
  const text = String(Number(value.toFixed(6)));
  return text === full || text === "0" || text === "-0" ? { text: full } : { text, full };
}

export function cut(text: string, limit: number): { text: string; full?: string } {
  return text.length > limit ? { text: `${text.slice(0, limit - 1)}…`, full: text } : { text };
}

/** The columns in table order: the feature id first, then the other attributes. */
export function orderColumns(attributes: LayerAttribute[], featureId: string | null) {
  const id = featureId ? attributes.find((attribute) => attribute.name === featureId) : undefined;
  return id ? [id, ...attributes.filter((attribute) => attribute !== id)] : attributes;
}

export function formatElapsed(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

// The feature form (D-129).

export type FieldInput =
  "text" | "integer" | "number" | "boolean" | "date" | "timestamp" | "timestamptz" | "json";

const INTEGER_TYPES = new Set(["smallint", "integer", "bigint", "int2", "int4", "int8"]);

export function fieldInput(attribute: LayerAttribute): FieldInput {
  const type = attribute.type.trim().toLowerCase();
  if (type === "json" || type === "jsonb") return "json";
  if (INTEGER_TYPES.has(type)) return "integer";
  switch (attributeKind(type)) {
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "date":
      return "date";
    case "timestamp":
      return "timestamp";
    case "timestamptz":
      return "timestamptz";
    default:
      return "text";
  }
}

/** A field as edited: its text, or empty (SQL null). A boolean's text is "true" or "false". */
export interface FieldDraft {
  text: string;
  empty: boolean;
}

export type Draft = Record<string, FieldDraft>;

/** The text an input shows for a stored value. */
export function toFieldText(input: FieldInput, value: unknown): string {
  if (value === null || value === undefined) return "";
  switch (input) {
    case "json":
      return JSON.stringify(value);
    case "timestamp":
      // datetime-local takes `YYYY-MM-DDTHH:MM[:SS]`, without fractions or a zone.
      return String(value)
        .replace(" ", "T")
        .replace(/\.\d+$/, "");
    case "boolean":
      return value === true || value === "true" ? "true" : "false";
    default:
      return typeof value === "object" ? JSON.stringify(value) : String(value);
  }
}

export function toDraft(attributes: LayerAttribute[], properties: Record<string, unknown>): Draft {
  const draft: Draft = {};
  for (const attribute of attributes) {
    const value = properties[attribute.name];
    draft[attribute.name] = {
      text: toFieldText(fieldInput(attribute), value),
      empty: value === null || value === undefined,
    };
  }
  return draft;
}

export type FieldValue = { ok: true; value: unknown } | { ok: false; error: string };

/** The JSON value to send for a field, or why its text cannot be one. */
export function fieldValue(name: string, input: FieldInput, field: FieldDraft): FieldValue {
  if (field.empty) return { ok: true, value: null };
  const text = field.text;
  switch (input) {
    case "integer": {
      const trimmed = text.trim();
      if (!/^-?\d+$/.test(trimmed)) return { ok: false, error: `${name} must be an integer.` };
      const value = Number(trimmed);
      // Past 2^53 a number loses digits: send the text and let PostgreSQL read it.
      return { ok: true, value: Number.isSafeInteger(value) ? value : trimmed };
    }
    case "number": {
      const trimmed = text.trim();
      const value = Number(trimmed);
      if (trimmed === "" || !Number.isFinite(value)) {
        return { ok: false, error: `${name} must be a number.` };
      }
      return { ok: true, value };
    }
    case "boolean":
      return { ok: true, value: text === "true" };
    case "json":
      try {
        return { ok: true, value: JSON.parse(text) };
      } catch {
        return { ok: false, error: `${name} must be valid JSON.` };
      }
    case "date":
    case "timestamp":
    case "timestamptz":
      if (text.trim() === "") return { ok: false, error: `${name} needs ${label(input)}.` };
      return { ok: true, value: text.trim() };
    default:
      return { ok: true, value: text };
  }
}

const label = (input: FieldInput) => (input === "date" ? "a date" : "a date and time");

export const sameField = (a: FieldDraft | undefined, b: FieldDraft | undefined) =>
  (a?.empty ?? true) === (b?.empty ?? true) && (a?.empty || (a?.text ?? "") === (b?.text ?? ""));
