/**
 * Helpers for the Data tab (D-090): sorting (D-164), the item API's query string,
 * and how a cell's value is shown. Then the feature form's fields
 * (D-129): which input each attribute gets, how a value becomes the text in it,
 * and how the text goes back to a JSON value for the item API. PostgreSQL checks
 * the value itself (D-125); the form only catches what an input can tell at once,
 * such as "abc" in an integer.
 */
import { exactNumber } from "@karta/job-types/form-rules";
import { attributeKind, type RowRule } from "@karta/job-types/row-rule";
import type { ItemPage, LayerAttribute } from "../api/types.ts";

export const PAGE_SIZE = 50;

/** The column the rows are sorted by (D-164). */
export interface Sort {
  attr: string;
  desc: boolean;
}

/** A header click: none, then ascending, then descending, then none. */
export function nextSort(current: Sort | null, attr: string): Sort | null {
  if (current?.attr !== attr) return { attr, desc: false };
  return current.desc ? null : { attr, desc: true };
}

const JSON_OR_ARRAY = /^(json|jsonb)$|\[\]$/i;

/** Why the rows cannot be sorted by an attribute; null when they can, or when it is not known yet. */
export function sortProblem(
  attribute: LayerAttribute,
  sorting: ItemPage["sorting"] | undefined,
): string | null {
  if (!sorting || sorting.columns.includes(attribute.name)) return null;
  if (!JSON_OR_ARRAY.test(attribute.type.trim())) {
    if (sorting.limited === "no_feature_id") {
      return "Cannot be sorted: the rows have no feature id.";
    }
    if (sorting.limited === "too_large") {
      return "Cannot be sorted: the table is large and this column has no index.";
    }
  }
  return "Cannot be sorted: this type has no order.";
}

/** A view box for the item API: [west, south, east, north], rounded so a tiny pan reuses the URL. */
export type ViewBox = [number, number, number, number];

export function bboxParam(box: ViewBox): string {
  return box.map((value) => Number(value.toFixed(5))).join(",");
}

/** Which rows to ask for: the filters' rule and the map view's box, always both (D-163). */
export interface RowQuery {
  rule: RowRule | null;
  bbox?: ViewBox | null;
  /** Only the rows that break a rule of their fields (D-180). */
  broken?: boolean;
}

function queryParams(
  { rule, bbox, broken }: RowQuery,
  params = new URLSearchParams(),
): URLSearchParams {
  if (rule) {
    params.set("filter", JSON.stringify(rule));
    params.set("filter-lang", "rule");
  }
  if (bbox) params.set("bbox", bboxParam(bbox));
  if (broken) params.set("broken", "true");
  return params;
}

export function itemsUrl(
  layerId: string,
  query: RowQuery & { sort?: Sort | null },
  cursor: string | null = null,
): string {
  const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (cursor) params.set("cursor", cursor);
  if (query.sort) params.set("sort", `${query.sort.desc ? "-" : ""}${query.sort.attr}`);
  return `/api/layers/${encodeURIComponent(layerId)}/items?${queryParams(query, params)}`;
}

export function countUrl(layerId: string, query: RowQuery): string {
  const params = queryParams(query).toString();
  return `/api/layers/${encodeURIComponent(layerId)}/items/count${params ? `?${params}` : ""}`;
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
      // As text where a double would lose digits.
      const exact = exactNumber(trimmed);
      return { ok: true, value: /^[-+.\deE]+$/.test(trimmed) ? exact : value };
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
