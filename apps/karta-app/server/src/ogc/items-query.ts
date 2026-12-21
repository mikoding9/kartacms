/**
 * The query parameters of `/ogc/collections/{id}/items` and `/items/{id}`
 * (D-088), checked and turned into what the data service takes. Anything the
 * standard or the collection's queryables do not define is refused, as are
 * repeated parameters.
 */
import type { RowRule } from "@karta/job-types/row-rule";
import type { CachedLayer } from "../catalog/cache.js";
import { CRS84, type ParsedCrs, parseCrs } from "../data/crs.js";
import { type Cursor, decodeCursor } from "../data/cursor.js";
import { datetimeRule, equalityRule, ParamError, queryableAttributes } from "../data/params.js";

/** Parameters every features request may carry: format, credentials, the map (D-071). */
const COMMON = ["f", "token", "api_key", "map"];
const ITEMS = [...COMMON, "limit", "bbox", "bbox-crs", "datetime", "crs", "cursor"];
const ITEM = [...COMMON, "crs"];

export const DEFAULT_LIMIT = 10;
export const DEFAULT_MAX_LIMIT = 10_000;

/** A request the route answers 400 InvalidParameterValue. */
export class InvalidParameter extends Error {}

export interface ItemsRequest {
  filters: RowRule[];
  bbox?: { box: [number, number, number, number]; crs: ParsedCrs };
  limit: number;
  cursor?: Cursor;
  crs: ParsedCrs;
  /** The CRS URI as the collection lists it, for Content-Crs. */
  crsUri: string;
}

export interface ItemRequest {
  crs: ParsedCrs;
  crsUri: string;
}

/** The one value of a parameter; a repeated parameter is refused. */
function single(search: URLSearchParams, name: string): string | undefined {
  const all = search.getAll(name);
  if (all.length > 1) throw new InvalidParameter(`The parameter ${name} is given more than once.`);
  return all[0];
}

function checkNames(search: URLSearchParams, allowed: ReadonlySet<string>): void {
  for (const name of new Set(search.keys())) {
    if (!allowed.has(name)) throw new InvalidParameter(`Unknown parameter ${name}.`);
    single(search, name);
  }
}

function checkFormat(search: URLSearchParams): void {
  const f = single(search, "f");
  if (f !== undefined && f !== "json" && f !== "geojson") {
    throw new InvalidParameter(`Unsupported f=${f}; use json or geojson.`);
  }
}

/** The CRS a parameter names, as the collection lists it; else 400. */
function listedCrs(
  value: string,
  name: string,
  crsList: readonly string[],
): { crs: ParsedCrs; uri: string } {
  const parsed = parseCrs(value);
  if (parsed) {
    for (const uri of crsList) {
      const listed = parseCrs(uri);
      if (listed && listed.srid === parsed.srid && listed.latLon === parsed.latLon) {
        return { crs: parsed, uri };
      }
    }
  }
  throw new InvalidParameter(`${name}=${value} is not one of the collection's CRS.`);
}

function outputCrs(search: URLSearchParams, crsList: readonly string[]) {
  const value = single(search, "crs");
  if (value === undefined) {
    const crs = parseCrs(CRS84);
    if (!crs) throw new Error("CRS84 does not parse.");
    return { crs, uri: CRS84 };
  }
  return listedCrs(value, "crs", crsList);
}

const NUMBER = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

/** 4 or 6 numbers; the heights of 6 are dropped (2D only). */
function parseBbox(text: string, crs: ParsedCrs): [number, number, number, number] {
  const parts = text.split(",").map((s) => s.trim());
  if ((parts.length !== 4 && parts.length !== 6) || !parts.every((p) => NUMBER.test(p))) {
    throw new InvalidParameter("bbox must be 4 or 6 comma-separated numbers.");
  }
  const n = parts.map(Number);
  const box = (n.length === 6 ? [n[0], n[1], n[3], n[4]] : n) as [number, number, number, number];
  const [a, b, c, d] = box;
  // Geographic boxes may cross the antimeridian (west > east) but not the
  // poles; the latitude is the first axis when latLon. A box reaching past a
  // pole is clamped to it, as clients often build boxes from rough extents.
  const geographic = crs.latLon || crs.srid === 4326;
  if (geographic) {
    const [si, ni] = crs.latLon ? [0, 2] : [1, 3];
    if ((box[si] as number) > (box[ni] as number)) {
      throw new InvalidParameter("bbox: the south edge must be at most the north edge.");
    }
    box[si] = Math.max(box[si] as number, -90);
    box[ni] = Math.min(box[ni] as number, 90);
    if ((box[si] as number) > (box[ni] as number)) {
      throw new InvalidParameter("bbox: the box lies beyond a pole.");
    }
  } else if (a > c || b > d) {
    throw new InvalidParameter("bbox: each lower corner value must be at most the upper one.");
  }
  return box;
}

function parseLimit(text: string | undefined, max: number): number {
  if (text === undefined) return Math.min(DEFAULT_LIMIT, max);
  if (!/^\d+$/.test(text) || Number(text) < 1) {
    throw new InvalidParameter("limit must be a positive integer.");
  }
  // Larger values are cut to the maximum (D-088).
  return Math.min(Number(text), max);
}

/** Runs a data-service parser; its ParamError becomes a 400. */
function param<T>(f: () => T): T {
  try {
    return f();
  } catch (e) {
    if (e instanceof ParamError) throw new InvalidParameter(e.message);
    throw e;
  }
}

/** The items request, or InvalidParameter. */
export function itemsRequest(
  layer: CachedLayer,
  search: URLSearchParams,
  options: { crsList: readonly string[]; maxLimit: number },
): ItemsRequest {
  const attributes = queryableAttributes(layer).map((a) => a.name);
  checkNames(search, new Set([...ITEMS, ...attributes]));
  checkFormat(search);
  const { crs, uri } = outputCrs(search, options.crsList);
  const limit = parseLimit(single(search, "limit"), options.maxLimit);

  let bbox: ItemsRequest["bbox"];
  const bboxText = single(search, "bbox");
  const bboxCrsText = single(search, "bbox-crs");
  const bboxCrs =
    bboxCrsText === undefined
      ? outputCrs(new URLSearchParams(), options.crsList).crs
      : listedCrs(bboxCrsText, "bbox-crs", options.crsList).crs;
  if (bboxText !== undefined) bbox = { box: parseBbox(bboxText, bboxCrs), crs: bboxCrs };

  let cursor: Cursor | undefined;
  const cursorText = single(search, "cursor");
  if (cursorText !== undefined) {
    cursor = decodeCursor(cursorText);
    if (!cursor)
      throw new InvalidParameter("cursor is not valid; take it from a next or prev link.");
  }

  const filters: RowRule[] = [];
  const datetime = single(search, "datetime");
  if (datetime !== undefined) {
    const rule = param(() => datetimeRule(layer, datetime));
    if (rule) filters.push(rule);
  }
  for (const name of attributes) {
    const value = single(search, name);
    if (value !== undefined) filters.push(param(() => equalityRule(layer, name, value)));
  }

  return {
    filters,
    ...(bbox ? { bbox } : {}),
    limit,
    ...(cursor ? { cursor } : {}),
    crs,
    crsUri: uri,
  };
}

/** One item's request, or InvalidParameter. */
export function itemRequest(
  search: URLSearchParams,
  options: { crsList: readonly string[] },
): ItemRequest {
  checkNames(search, new Set(ITEM));
  checkFormat(search);
  const { crs, uri } = outputCrs(search, options.crsList);
  return { crs, crsUri: uri };
}

/** The queryables and other metadata take the common parameters only. */
export function metadataRequest(search: URLSearchParams): void {
  checkNames(search, new Set(COMMON));
  const f = single(search, "f");
  if (f !== undefined && f !== "json") {
    throw new InvalidParameter(`Unsupported f=${f}; use json.`);
  }
}
