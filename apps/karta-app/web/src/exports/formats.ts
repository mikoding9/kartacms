/**
 * What the Export dialog and Files › Exports share (D-097 to D-100): the formats,
 * the coordinate systems, who may export, and the request body.
 */

import { mapChanged, POLL_MS } from "../activity/shared.tsx";
import type {
  ExportFormat,
  ExportJson,
  ExportRequest,
  Job,
  Layer,
  LayerAttribute,
} from "../api/types.ts";
import { type FilterRule, type Filters, filterRule } from "../layers/filters.ts";

export const FORMATS: { value: ExportFormat; label: string; help: string }[] = [
  { value: "gpkg", label: "GeoPackage", help: "One file for QGIS and most GIS tools." },
  { value: "geojson", label: "GeoJSON", help: "For web maps and scripts. Always WGS84." },
  {
    value: "csv",
    label: "CSV",
    help: "For spreadsheets. Points as x and y, other shapes as WKT. Text that looks like a formula gets an apostrophe in front.",
  },
  { value: "shapefile", label: "Shapefile", help: "For older GIS tools. A zip file." },
  { value: "flatgeobuf", label: "FlatGeobuf", help: "Fast to read and stream, for large data." },
  { value: "kml", label: "KML", help: "For Google Earth. Always WGS84." },
];

export const formatLabel = (format: string) =>
  FORMATS.find((item) => item.value === format)?.label ?? format;

/** GeoJSON and KML are always WGS84 (D-097). */
export const fixedWgs84 = (format: ExportFormat) => format === "geojson" || format === "kml";

export const WGS84 = "EPSG:4326";
export const WEB_MERCATOR = "EPSG:3857";

/** "Other EPSG code…" in the system list. */
export const OTHER_CRS = "other";

/** WGS84, Web Mercator, the layer's own system and the configured extras, without duplicates. */
export function crsOptions(
  layer: Pick<Layer, "srid">,
  extra: readonly string[] = [],
): { value: string; label: string }[] {
  const options = [
    { value: WGS84, label: "WGS84 (EPSG:4326)" },
    { value: WEB_MERCATOR, label: "Web Mercator (EPSG:3857)" },
  ];
  const own = layer.srid ? `EPSG:${layer.srid}` : null;
  if (own && own !== WGS84 && own !== WEB_MERCATOR) {
    options.push({ value: own, label: `The layer's own (${own})` });
  }
  for (const code of extra) {
    if (!options.some((o) => o.value === code)) options.push({ value: code, label: code });
  }
  return options;
}

export function crsLabel(crs: string): string {
  if (crs === WGS84) return "WGS84";
  if (crs === WEB_MERCATOR) return "Web Mercator";
  return crs;
}

/** An EPSG code as typed: digits, with or without `EPSG:`. Returns `EPSG:<code>` or null. */
export function parseEpsg(text: string): string | null {
  const match = /^(?:epsg:)?\s*(\d{1,9})$/i.exec(text.trim());
  const code = match?.[1] ? Number(match[1]) : 0;
  return code > 0 ? `EPSG:${code}` : null;
}

/**
 * Whether the caller may export the layer (D-099). Remote layers never (D-097);
 * uploaded rasters as their COG only (D-105).
 */
export function layerExportable(layer: Layer): boolean {
  if (layer.sourceType === "remote") return false;
  const raster = layer.kind === "raster" && layer.sourceType === "upload";
  if (!raster && layer.kind !== "vector") return false;
  return layer.canExport;
}

/** The layer's attributes an export can choose from (the geometry is always written). */
export function exportAttributes(layer: Layer): LayerAttribute[] {
  return layer.attributes.filter((attribute) => attribute.name !== layer.geometryColumn);
}

/** The chips as a rule on those attributes. */
export const exportFilters = (layer: Layer, filters: Filters): FilterRule =>
  filterRule(filters, exportAttributes(layer));

/** The feature id, always kept (D-097). */
export const featureIdOf = (layer: Layer) => layer.effectiveFeatureId ?? null;

/** Shapefile field names are cut to 10 characters. */
export const SHAPEFILE_NAME_LIMIT = 10;

export function longShapefileNames(names: string[]): string[] {
  return names.filter((name) => name.length > SHAPEFILE_NAME_LIMIT);
}

export type BBox = [number, number, number, number];

/** A problem with a [west, south, east, north] box in WGS84, or null when it is fine. */
export function bboxProblem(box: (number | null)[]): string | null {
  if (box.length !== 4 || box.some((value) => value === null || !Number.isFinite(value))) {
    return "Enter all four edges as numbers.";
  }
  const [west, south, east, north] = box as BBox;
  if ([west, east].some((x) => x < -180 || x > 180)) return "West and east are -180 to 180.";
  if ([south, north].some((y) => y < -90 || y > 90)) return "South and north are -90 to 90.";
  if (west >= east) return "West must be less than east.";
  if (south >= north) return "South must be less than north.";
  return null;
}

export interface ExportDraft {
  format: ExportFormat;
  /** A value of `crsOptions`, or OTHER_CRS. */
  crs: string;
  otherCrs: string;
  area: "all" | "box";
  box: (number | null)[];
  /** What `exportFilters` made of the chips. */
  filter: FilterRule;
  /** The chosen attributes; all of them by default. */
  attributes: string[];
}

/**
 * The request body, or a reason it cannot be sent. Leaves out what is the
 * default: the system for GeoJSON and KML, the whole area, no filters, every attribute.
 */
export function exportRequest(
  draft: ExportDraft,
  all: string[],
): { request: ExportRequest } | { problem: string } {
  const request: ExportRequest = { format: draft.format };
  if (!fixedWgs84(draft.format)) {
    if (draft.crs === OTHER_CRS) {
      const crs = parseEpsg(draft.otherCrs);
      if (!crs) return { problem: "Enter an EPSG code, e.g. 25832." };
      request.crs = crs;
    } else {
      request.crs = draft.crs;
    }
  }
  if (draft.area === "box") {
    const problem = bboxProblem(draft.box);
    if (problem) return { problem };
    request.area = { bbox: draft.box as BBox };
  }
  // A filter that says what is wrong must not quietly export more rows.
  if (draft.filter.problem) return { problem: draft.filter.problem };
  if (draft.filter.errors.size > 0) return { problem: "Correct or remove the marked filter." };
  if (draft.filter.rule) request.filter = draft.filter.rule;
  if (draft.attributes.length < all.length) {
    request.attributes = all.filter((name) => draft.attributes.includes(name));
  }
  return { request };
}

/** The part of a request the feature count depends on. */
export function estimateBody(request: ExportRequest): ExportRequest {
  const { format, area, filter } = request;
  return { format, ...(area ? { area } : {}), ...(filter ? { filter } : {}) };
}

export const isExportActive = (item: Pick<ExportJson, "status">) =>
  item.status === "queued" || item.status === "running";

/** Poll every 2 s while an export is unfinished (as the Jobs page does). */
export function exportsRefreshInterval(data: { exports: ExportJson[] } | undefined): number {
  return data?.exports.some(isExportActive) ? POLL_MS : 0;
}

/** The list with the progress that job events told: an export is its job's (D-276). */
export function progressInExports<T extends { exports: ExportJson[] }>(
  data: T,
  tell: <J extends Pick<Job, "id" | "status" | "progress">>(job: J) => J,
): T {
  const exports = mapChanged(data.exports, (item) => {
    if (item.jobId === null) return item;
    const { status, progress } = item;
    const told = tell({ id: item.jobId, status, progress }).progress;
    return told === progress ? item : { ...item, progress: told };
  });
  return exports === data.exports ? data : { ...data, exports };
}

/** Matches every key of the exports list, whatever its page, sort or filters (D-143). */
export const isExportsKey = (key: unknown) =>
  typeof key === "string" && /^\/api\/exports(\?|$)/.test(key);
