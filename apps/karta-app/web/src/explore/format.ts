/** Wording and formatting shared by the explore pages. */
import type { CatalogueItem, CatalogueLayer } from "./api.ts";

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

/** "22 Dec 2026" in the reader's locale; the raw text if it is not a date. */
export function formatDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : dateFormat.format(date);
}

/** "Map", "Vector layer" or "Raster layer". */
export function typeLabel(item: Pick<CatalogueItem, "type" | "layer">): string {
  if (item.type === "map") return "Map";
  return item.layer?.kind === "raster" ? "Raster layer" : "Vector layer";
}

export const kindLabel = (kind: CatalogueLayer["kind"]) =>
  kind === "raster" ? "Raster layer" : "Vector layer";

const GEOMETRY: Record<string, string> = {
  point: "Points",
  multipoint: "Points",
  linestring: "Lines",
  multilinestring: "Lines",
  polygon: "Polygons",
  multipolygon: "Polygons",
  geometrycollection: "Mixed geometry",
  geometry: "Mixed geometry",
};

/** "Polygons" for MultiPolygon and so on; null when there is no geometry type. */
export function geometryLabel(geometryType: string | null): string | null {
  if (!geometryType) return null;
  return GEOMETRY[geometryType.toLowerCase()] ?? geometryType;
}

const SOURCE: Record<CatalogueLayer["sourceType"], string> = {
  postgis_table: "Database table",
  upload: "Uploaded file",
  remote: "Remote service",
};

export const sourceLabel = (sourceType: CatalogueLayer["sourceType"]) =>
  SOURCE[sourceType] ?? sourceType;

/** "0 to 14", or one number when both are the same. */
export const zoomRange = (minZoom: number, maxZoom: number) =>
  minZoom === maxZoom ? String(minZoom) : `${minZoom} to ${maxZoom}`;
