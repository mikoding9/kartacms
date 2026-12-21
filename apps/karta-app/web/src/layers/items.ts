/**
 * Helpers for the Data tab (D-090): which filter each column offers, the item API's
 * query string, and how a cell's value is shown.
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

export function itemsUrl(layerId: string, filters: Filters, cursor: string | null): string {
  const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (cursor) params.set("cursor", cursor);
  for (const [key, value] of filterParams(filters)) params.append(key, value);
  return `/api/layers/${encodeURIComponent(layerId)}/items?${params}`;
}

export function countUrl(layerId: string, filters: Filters): string {
  const params = filterParams(filters).toString();
  return `/api/layers/${encodeURIComponent(layerId)}/items/count${params ? `?${params}` : ""}`;
}

export function filterLabel(name: string, filter: ColumnFilter): string {
  return filter.op === "contains"
    ? `${name} contains “${filter.value}”`
    : `${name} = ${filter.value}`;
}

const TEXT_LIMIT = 80;
const JSON_LIMIT = 60;

/**
 * A cell's text: null is `null` (shown muted), JSON and arrays are serialised, and
 * long values are cut with `…`. `full` is set when the text was cut, for a tooltip.
 */
export function formatCell(value: unknown): { text: string; full?: string; isNull?: true } {
  if (value === null || value === undefined) return { text: "null", isNull: true };
  if (typeof value === "object") return cut(JSON.stringify(value), JSON_LIMIT);
  return cut(String(value), TEXT_LIMIT);
}

function cut(text: string, limit: number): { text: string; full?: string } {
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
