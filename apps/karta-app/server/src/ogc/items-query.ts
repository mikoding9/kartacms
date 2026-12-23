/**
 * The query parameters of `/ogc/collections/{id}/items` and `/items/{id}`
 * (D-088), checked and turned into what the data service takes. Anything the
 * standard or the collection's queryables do not define is refused, as are
 * repeated parameters.
 */
import type { CachedLayer } from "../catalog/cache.js";
import { CRS84, type ParsedCrs, parseCrs } from "../data/crs.js";
import { type Cursor, decodeCursor } from "../data/cursor.js";
import {
  boxOf,
  datetimeRule,
  equalityRule,
  ParamError,
  queryableAttributes,
} from "../data/params.js";
import { parseFilter } from "../filters/parse.js";
import type { FilterNode } from "../filters/types.js";

/** Parameters every features request may carry: format, credentials, the map (D-071). */
const COMMON = ["f", "token", "api_key", "map"];
const ITEMS = [
  ...COMMON,
  "limit",
  "bbox",
  "bbox-crs",
  "filter",
  "filter-lang",
  "filter-crs",
  "datetime",
  "crs",
  "cursor",
];
/** The values of `filter-lang`, the default first (D-162). */
export const FILTER_LANGS = ["cql2-text", "cql2-json"] as const;
const ITEM = [...COMMON, "crs"];

export const DEFAULT_LIMIT = 10;
export const DEFAULT_MAX_LIMIT = 10_000;

/** A request the route answers 400 InvalidParameterValue. */
export class InvalidParameter extends Error {}

export interface ItemsRequest {
  filters: FilterNode[];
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

function parseBbox(text: string, crs: ParsedCrs): [number, number, number, number] {
  const parts = text.split(",").map((s) => s.trim());
  if (!parts.every((p) => NUMBER.test(p))) {
    throw new InvalidParameter("bbox must be 4 or 6 comma-separated numbers.");
  }
  return param(() => boxOf(parts.map(Number), crs, "bbox"));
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

/** `filter`, in `filter-lang` and `filter-crs`; those two are checked on their own too. */
function filterOf(
  layer: CachedLayer,
  search: URLSearchParams,
  crsList: readonly string[],
): FilterNode | undefined {
  const langText = single(search, "filter-lang") ?? FILTER_LANGS[0];
  const lang = FILTER_LANGS.find((l) => l === langText);
  if (!lang) {
    throw new InvalidParameter(`Unsupported filter-lang; use ${FILTER_LANGS.join(" or ")}.`);
  }
  const { crs } = listedCrs(single(search, "filter-crs") ?? CRS84, "filter-crs", crsList);
  const text = single(search, "filter");
  return text === undefined ? undefined : param(() => parseFilter(layer, text, { lang, crs }));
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

  const filters: FilterNode[] = [];
  const datetime = single(search, "datetime");
  if (datetime !== undefined) {
    const rule = param(() => datetimeRule(layer, datetime));
    if (rule) filters.push(rule);
  }
  const filter = filterOf(layer, search, options.crsList);
  if (filter) filters.push(filter);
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
