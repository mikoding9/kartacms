/**
 * Builds every upstream request of the remote-layer proxy (D-092). The client
 * contributes only the tile coordinates, as integers checked against the
 * tile matrix: the URL comes from the stored template, then the admin's query
 * and header rules are applied, with `{secret}` filled in rule values only
 * (D-093). Nothing else from the client request reaches the upstream.
 */
import type { RemoteRule } from "../db/schema.js";
import { usesSecret } from "./options.js";
import { secretTarget } from "./secret-target.js";

/** What the proxy needs of a remote source: `CachedLayer.remote` fits it. */
export interface UpstreamSource {
  protocol: "xyz" | "wms" | "vector_xyz" | "tilejson" | "pmtiles";
  /** The address as entered. */
  url?: string | undefined;
  urlTemplate: string;
  options: Readonly<Record<string, unknown>>;
  headerRules: readonly RemoteRule[];
  queryRules: readonly RemoteRule[];
}

export interface UpstreamRequest {
  url: string;
  headers: Record<string, string>;
}

/** The highest zoom the proxy accepts. */
export const MAX_PROXY_ZOOM = 24;
/** Half the width of the Web Mercator square, in metres (EPSG:3857). */
const ORIGIN_SHIFT = 20037508.342789244;
const SECRET = "{secret}";

/** The request cannot be built: a bad tile, or a rule needs a secret that is missing. */
export class UpstreamRequestError extends Error {
  constructor(
    readonly code: "bad_tile" | "secret_missing" | "secret_over_http",
    message: string,
  ) {
    super(message);
    this.name = "UpstreamRequestError";
  }
}

/**
 * Tile coordinates from path segments: plain decimal integers, z from 0 to
 * 24, x and y below 2^z. Undefined for anything else.
 */
export function parseTile(
  zText: string,
  xText: string,
  yText: string,
): { z: number; x: number; y: number } | undefined {
  const int = (t: string) => (/^\d{1,8}$/.test(t) ? Number(t) : undefined);
  const z = int(zText);
  const x = int(xText);
  const y = int(yText);
  if (z === undefined || x === undefined || y === undefined) return undefined;
  return validTile(z, x, y) ? { z, x, y } : undefined;
}

function validTile(z: number, x: number, y: number): boolean {
  if (![z, x, y].every(Number.isSafeInteger)) return false;
  if (z < 0 || z > MAX_PROXY_ZOOM) return false;
  const n = 2 ** z;
  return x >= 0 && y >= 0 && x < n && y < n;
}

/** The tile's bounding box in EPSG:3857 metres: minx, miny, maxx, maxy. */
export function tileBbox3857(z: number, x: number, y: number): [number, number, number, number] {
  const size = (2 * ORIGIN_SHIFT) / 2 ** z;
  const minx = -ORIGIN_SHIFT + x * size;
  const maxy = ORIGIN_SHIFT - y * size;
  return [minx, maxy - size, minx + size, maxy];
}

/** Replaces `{name}`, or its percent-encoded form `%7Bname%7D`, everywhere. */
function fill(template: string, name: string, value: string): string {
  const encoded = new RegExp(`%7B${name.replace(/-/g, "\\-")}%7D`, "gi");
  return template.split(`{${name}}`).join(value).replace(encoded, value);
}

/** A rule value with `{secret}` filled in; throws when it needs a missing secret. */
function ruleValue(value: string, secret: string | null): string {
  if (!value.includes(SECRET)) return value;
  if (secret === null) {
    throw new UpstreamRequestError("secret_missing", "A rule uses the secret, but none is set.");
  }
  return value.split(SECRET).join(secret);
}

/**
 * Applies the query rules (set, or remove when a rule has no value) and the
 * header rules to a URL that has no placeholders left.
 */
function withRules(
  source: Pick<UpstreamSource, "headerRules" | "queryRules">,
  secret: string | null,
  filled: string,
): UpstreamRequest {
  const url = new URL(filled);
  for (const rule of source.queryRules) {
    if (rule.value === undefined) url.searchParams.delete(rule.name);
    else url.searchParams.set(rule.name, ruleValue(rule.value, secret));
  }
  const headers: Record<string, string> = {};
  for (const rule of source.headerRules) {
    if (rule.value === undefined) delete headers[rule.name.toLowerCase()];
    else headers[rule.name.toLowerCase()] = ruleValue(rule.value, secret);
  }
  return { url: url.href, headers };
}

/**
 * The upstream request for one tile. `{z}`, `{x}`, `{y}` and `{-y}` (TMS
 * row) are filled; a source with `scheme: "tms"` has its `{y}` flipped too,
 * since the proxy is always addressed in XYZ rows. For WMS,
 * `{bbox-epsg-3857}` is the tile's box in metres. Throws UpstreamRequestError.
 */
export function upstreamRequest(
  source: UpstreamSource,
  secret: string | null,
  z: number,
  x: number,
  y: number,
): UpstreamRequest {
  if (!validTile(z, x, y)) throw new UpstreamRequestError("bad_tile", "The tile is out of range.");
  // A layer from before this was refused when it is saved (D-223).
  if (
    source.url !== undefined &&
    usesSecret([...source.headerRules, ...source.queryRules]) &&
    secretTarget(source.url, source.urlTemplate) === "insecure"
  ) {
    throw new UpstreamRequestError(
      "secret_over_http",
      "The address is https and its tiles are not: the secret is not sent.",
    );
  }
  const tmsY = 2 ** z - 1 - y;
  const rowY = source.options.scheme === "tms" ? tmsY : y;
  let url = source.urlTemplate;
  url = fill(url, "z", String(z));
  url = fill(url, "x", String(x));
  url = fill(url, "y", String(rowY));
  url = fill(url, "-y", String(tmsY));
  if (url.includes("bbox-epsg-3857") || /%7Bbbox-epsg-3857%7D/i.test(url)) {
    url = fill(url, "bbox-epsg-3857", tileBbox3857(z, x, y).map(String).join(","));
  }
  return withRules(source, secret, url);
}

/**
 * The upstream request for a whole file (remote PMTiles): the stored URL with
 * the rules applied, no coordinates. Throws UpstreamRequestError.
 */
export function upstreamFileRequest(
  source: Pick<UpstreamSource, "urlTemplate" | "headerRules" | "queryRules">,
  secret: string | null,
): UpstreamRequest {
  return withRules(source, secret, source.urlTemplate);
}
