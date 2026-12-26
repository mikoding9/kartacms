/**
 * Test connection for remote layers (D-091): one request (or two, for a
 * PMTiles header and its metadata) through the outbound guard, and the
 * settings derived from what came back. Every probe answers
 * `{ok, status?, contentType?, bytes?, ms, message}`; messages are plain words
 * and never hold the address or the secret.
 *
 * WMS capabilities are parsed with saxes, a non-validating parser that never
 * fetches anything and expands only the five predefined entities: a document
 * that declares entities is refused outright (billion laughs, XXE).
 */

import { performance } from "node:perf_hooks";
import zlib from "node:zlib";
import { SaxesParser } from "saxes";
import { APP_NAME } from "../brand.js";
import type { RemoteRule } from "../db/schema.js";
import { OutboundError, type SafeFetcher, type SafeFetchInit } from "../net/types.js";
import { absoluteUrl } from "../styles/assemble.js";
import { HEADER_BYTES, parseHeader } from "../tiles/pmtiles.js";
import {
  MAX_SOURCE_LAYERS,
  type RemoteKind,
  type RemoteOptions,
  type RemoteProtocol,
  SECRET_PLACEHOLDER,
} from "./options.js";
import { REMOTE_DIRECTORY_MAX_BYTES } from "./pmtiles-source.js";
import { tileBbox3857 as bbox3857, UpstreamRequestError, upstreamFileRequest } from "./upstream.js";

/** What the guard is asked for: a fresh request each, small limits for documents (D-091). */
export type ProbeFetcher = Pick<SafeFetcher, "fetch">;

export interface ProbeResult {
  ok: boolean;
  status?: number | undefined;
  contentType?: string | undefined;
  bytes?: number | undefined;
  /** Milliseconds, whole. */
  ms: number;
  message: string;
}

export interface WmsStyle {
  name: string;
  title: string;
}

export interface WmsLayer {
  name: string;
  title: string;
  styles: WmsStyle[];
  /** EPSG:3857 (or the older EPSG:900913) is offered, directly or by a parent layer. */
  supports3857: boolean;
  /** [west, south, east, north] in WGS84, if the capabilities give one. */
  bounds: [number, number, number, number] | null;
}

export interface WmsCapabilities {
  version: "1.3.0" | "1.1.1";
  layers: WmsLayer[];
  formats: string[];
  title: string | null;
}

/** What the API returns beside the probe, and what a layer is created from. */
export interface Derived {
  kind: RemoteKind;
  urlTemplate: string;
  options: RemoteOptions;
  layers?: WmsLayer[] | undefined;
  /** WMS: the GetMap formats the service lists. */
  formats?: string[] | undefined;
  sourceLayers?: string[] | undefined;
}

/** The proxy's rules and secret, applied to probe requests when the proxy is on (D-092). */
export interface ProbeRules {
  headerRules: readonly RemoteRule[];
  queryRules: readonly RemoteRule[];
  secret: string | null;
}

export interface ProbeInput {
  protocol: RemoteProtocol;
  url: string;
  options: RemoteOptions;
  /** Null with the proxy off: the request goes out as the address says. */
  rules: ProbeRules | null;
}

/** A probe that did not pass, with a message fit for an admin. */
export class ProbeFailure extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly contentType?: string,
    readonly bytes?: number,
  ) {
    super(message);
    this.name = "ProbeFailure";
  }
}

export const RASTER_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
export const VECTOR_TYPES = [
  "application/vnd.mapbox-vector-tile",
  "application/x-protobuf",
  "application/octet-stream",
];
const MAX_METADATA_BYTES = 1024 * 1024;
const MAX_XML_ELEMENTS = 200_000;
const MAX_XML_DEPTH = 64;
/** Of a WMS: its layers and their styles, each layer's inherited ones counted again (D-223). */
const MAX_WMS_ENTRIES = 50_000;
const MAX_WMS_NAME = 200;

const mediaType = (ct: string | null | undefined) =>
  (ct ?? "").split(";")[0]?.trim().toLowerCase() ?? "";

const TEST_FAILED = "The test did not work. Check the address and try again.";

/** What another server's status means for the address that was tried. */
function statusMessage(status: number): string {
  if (status === 404 || status === 410) {
    return `That server has nothing at this address (${status}). Check it for typing errors.`;
  }
  if (status === 401 || status === 403) {
    return `That server refused the request (${status}). It may want a key or a password.`;
  }
  if (status === 429) return "That server gets too many requests (429). Try again later.";
  if (status >= 500) return `That server has a problem (${status}). Try again later.`;
  return `That server answered ${status}. Check the address and try again.`;
}

/** An OutboundError (or anything else) in plain words, without the URL. */
export function outboundMessage(e: unknown): { message: string; status?: number | undefined } {
  if (e instanceof ProbeFailure) return { message: e.message, status: e.status };
  if (e instanceof OutboundError) {
    switch (e.code) {
      case "bad_status": {
        const status = e.status ?? Number(/status (\d{3})/.exec(e.message)?.[1] ?? Number.NaN);
        return Number.isFinite(status)
          ? { message: statusMessage(status), status }
          : { message: "That server answered with an error. Check the address and try again." };
      }
      case "blocked_address":
        return {
          message: `This address is on a private network, which ${APP_NAME} doesn't open. Whoever runs this server can allow it with KARTA_PROXY_ALLOW_PRIVATE.`,
        };
      case "timeout":
        return { message: "That server did not answer in time. Try again later." };
      case "too_large":
        return { message: "The response is too large." };
      case "too_many_redirects":
        return { message: "The server redirected too many times." };
      case "bad_url":
        return { message: "The address cannot be requested." };
      case "bad_body":
        return {
          message:
            "The answer could not be read. Check that the address is right, and of the kind you chose.",
        };
      case "network":
        return { message: "That server can't be reached. Check the address for typing errors." };
      default:
        if ((e.code as string) === "busy") return { message: "Too many requests; try again." };
        if ((e.code as string) === "bad_header") return { message: "A header rule was refused." };
        return { message: TEST_FAILED };
    }
  }
  return { message: TEST_FAILED };
}

// ---------------------------------------------------------------- requests

/**
 * Applies the query and header rules to a URL, as the proxy does
 * (src/remote/upstream.ts); `{secret}` only in values (D-093).
 */
export function applyRules(
  url: string,
  rules: ProbeRules | null,
): { url: string; headers: Record<string, string> } {
  if (!rules) return { url, headers: {} };
  try {
    return upstreamFileRequest(
      { urlTemplate: url, headerRules: rules.headerRules, queryRules: rules.queryRules },
      rules.secret,
    );
  } catch (e) {
    if (e instanceof UpstreamRequestError) {
      throw new ProbeFailure(`A rule uses ${SECRET_PLACEHOLDER}, but no secret is set.`);
    }
    throw e;
  }
}

/** Web Mercator bounds of a tile in metres: minx,miny,maxx,maxy. */
export function tileBbox3857(z: number, x: number, y: number): string {
  return bbox3857(z, x, y).join(",");
}

/**
 * A template with z/x/y (and {-y}, {bbox-epsg-3857}) filled in. With scheme
 * "tms", {y} is the TMS row too, as the proxy fills it.
 */
export function fillTemplate(
  template: string,
  z: number,
  x: number,
  y: number,
  scheme?: "xyz" | "tms" | undefined,
): string {
  return template
    .replaceAll("{z}", String(z))
    .replaceAll("{x}", String(x))
    .replaceAll("{y}", String(scheme === "tms" ? 2 ** z - 1 - y : y))
    .replaceAll("{-y}", String(2 ** z - 1 - y))
    .replaceAll("{bbox-epsg-3857}", tileBbox3857(z, x, y));
}

async function timed<T>(
  run: () => Promise<T>,
): Promise<{ value?: T; error?: unknown; ms: number }> {
  const start = performance.now();
  try {
    const value = await run();
    return { value, ms: Math.round(performance.now() - start) };
  } catch (error) {
    return { error, ms: Math.round(performance.now() - start) };
  }
}

function failed(error: unknown, ms: number): ProbeResult {
  const { message, status } = outboundMessage(error);
  const f = error instanceof ProbeFailure ? error : undefined;
  return {
    ok: false,
    ...(status !== undefined ? { status } : {}),
    ...(f?.contentType !== undefined ? { contentType: f.contentType } : {}),
    ...(f?.bytes !== undefined ? { bytes: f.bytes } : {}),
    ms,
    message,
  };
}

async function get(
  fetcher: ProbeFetcher,
  url: string,
  rules: ProbeRules | null,
  init: Omit<SafeFetchInit, "headers"> = {},
) {
  const request = applyRules(url, rules);
  return fetcher.fetch(request.url, {
    ...init,
    // With a secret, no redirect to another server (D-093).
    sameOriginOnly: rules?.secret != null,
    ...(Object.keys(request.headers).length > 0 ? { headers: request.headers } : {}),
  });
}

// ---------------------------------------------------------------- XYZ

/** The tile a probe fetches: the centre tile at the minimum zoom (0/0/0 by default). */
export function probeTile(minZoom = 0): { z: number; x: number; y: number } {
  const z = Math.max(0, Math.min(24, minZoom));
  const c = z === 0 ? 0 : 2 ** (z - 1);
  return { z, x: c, y: c };
}

/** Fetches one tile and checks its content type for the kind. */
export async function probeXyz(
  fetcher: ProbeFetcher,
  template: string,
  kind: RemoteKind,
  options: {
    minZoom?: number | undefined;
    scheme?: "xyz" | "tms" | undefined;
    rules?: ProbeRules | null;
  } = {},
): Promise<ProbeResult> {
  const { z, x, y } = probeTile(options.minZoom);
  const accept = kind === "raster" ? "image/*" : `${VECTOR_TYPES.join(", ")}, */*;q=0.5`;
  const r = await timed(() =>
    get(fetcher, fillTemplate(template, z, x, y, options.scheme), options.rules ?? null, {
      accept,
    }),
  );
  if (!r.value) return failed(r.error, r.ms);
  const res = r.value;
  const contentType = res.headers.get("content-type") ?? undefined;
  const type = mediaType(contentType);
  const base = { status: res.status, contentType, bytes: res.body.byteLength, ms: r.ms };
  if (kind === "raster") {
    if (!RASTER_TYPES.includes(type)) {
      return { ...base, ok: false, message: "Not a PNG, JPEG, WebP or GIF image." };
    }
    return { ...base, ok: true, message: `Tile ${z}/${x}/${y} is an image.` };
  }
  // An empty vector tile may come as 204 without a type.
  if (res.status === 204 || res.body.byteLength === 0) {
    return { ...base, ok: true, message: `Tile ${z}/${x}/${y} is empty.` };
  }
  if (!VECTOR_TYPES.includes(type)) {
    return { ...base, ok: false, message: "Not a vector tile (Mapbox Vector Tile)." };
  }
  return { ...base, ok: true, message: `Tile ${z}/${x}/${y} is a vector tile.` };
}

// ---------------------------------------------------------------- WMS

interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

/** Local name: `wms:Layer` → `Layer`. */
const local = (name: string) => name.slice(name.indexOf(":") + 1);

/** A small tree of the document, refusing DTD entities, deep nesting and huge documents. */
export function parseXml(text: string): XmlNode {
  const parser = new SaxesParser({ xmlns: false, position: true });
  const root: XmlNode = { name: "#document", attrs: {}, children: [], text: "" };
  const stack: XmlNode[] = [root];
  let elements = 0;
  parser.on("doctype", (doctype) => {
    // A DOCTYPE alone is common (WMS 1.1.1); entity declarations are refused.
    if (/<!ENTITY/i.test(doctype)) {
      throw new ProbeFailure("The capabilities document declares XML entities; it is refused.");
    }
  });
  parser.on("opentag", (tag) => {
    elements++;
    if (elements > MAX_XML_ELEMENTS || stack.length > MAX_XML_DEPTH) {
      throw new ProbeFailure("The capabilities document is too large to read.");
    }
    const attrs: Record<string, string> = {};
    for (const [k, v] of Object.entries(tag.attributes)) attrs[local(k)] = String(v);
    const node: XmlNode = { name: local(tag.name), attrs, children: [], text: "" };
    stack[stack.length - 1]?.children.push(node);
    stack.push(node);
  });
  parser.on("closetag", () => {
    stack.pop();
  });
  const onText = (t: string) => {
    const top = stack[stack.length - 1];
    if (top) top.text += t;
  };
  parser.on("text", onText);
  parser.on("cdata", onText);
  parser.on("error", (e) => {
    throw e;
  });
  try {
    parser.write(text).close();
  } catch (e) {
    if (e instanceof ProbeFailure) throw e;
    throw new ProbeFailure("The capabilities document is not well-formed XML.");
  }
  return root;
}

const child = (n: XmlNode, name: string) => n.children.find((c) => c.name === name);
const children = (n: XmlNode, name: string) => n.children.filter((c) => c.name === name);
const textOf = (n: XmlNode | undefined) => n?.text.trim() ?? "";

function num(s: string | undefined): number | undefined {
  if (s === undefined || s.trim() === "") return undefined;
  const v = Number(s);
  return Number.isFinite(v) ? v : undefined;
}

function wgs84Box(layer: XmlNode, v130: boolean): WmsLayer["bounds"] | undefined {
  if (v130) {
    const box = child(layer, "EX_GeographicBoundingBox");
    if (!box) return undefined;
    const w = num(textOf(child(box, "westBoundLongitude")));
    const e = num(textOf(child(box, "eastBoundLongitude")));
    const s = num(textOf(child(box, "southBoundLatitude")));
    const n = num(textOf(child(box, "northBoundLatitude")));
    return w !== undefined && s !== undefined && e !== undefined && n !== undefined
      ? [w, s, e, n]
      : undefined;
  }
  const box = child(layer, "LatLonBoundingBox");
  if (!box) return undefined;
  const w = num(box.attrs.minx);
  const s = num(box.attrs.miny);
  const e = num(box.attrs.maxx);
  const n = num(box.attrs.maxy);
  return w !== undefined && s !== undefined && e !== undefined && n !== undefined
    ? [w, s, e, n]
    : undefined;
}

const WEB_MERCATOR = new Set(["EPSG:3857", "EPSG:900913"]);

/** Reads a WMS 1.3.0 or 1.1.1 capabilities document. Throws ProbeFailure. */
export function parseWmsCapabilities(text: string): WmsCapabilities {
  const doc = parseXml(text);
  const root = doc.children[0];
  if (!root || (root.name !== "WMS_Capabilities" && root.name !== "WMT_MS_Capabilities")) {
    throw new ProbeFailure("Not a WMS capabilities document.");
  }
  const declared = root.attrs.version;
  const version: WmsCapabilities["version"] =
    declared === "1.1.1" || declared === "1.1.0" || root.name === "WMT_MS_Capabilities"
      ? "1.1.1"
      : "1.3.0";
  const v130 = version === "1.3.0";
  const capability = child(root, "Capability");
  if (!capability) throw new ProbeFailure("The capabilities document has no Capability section.");
  const getMap = child(child(capability, "Request") ?? capability, "GetMap");
  const formats = getMap ? children(getMap, "Format").map((f) => textOf(f)) : [];
  const title = textOf(child(child(root, "Service") ?? root, "Title")) || null;

  const layers: WmsLayer[] = [];
  const crsTag = v130 ? "CRS" : "SRS";
  const nameOf = (node: XmlNode) => {
    const name = textOf(child(node, "Name"));
    return name.length <= MAX_WMS_NAME ? name : "";
  };
  const titleOf = (node: XmlNode, name: string) =>
    (textOf(child(node, "Title")) || name).slice(0, MAX_WMS_NAME);
  let entries = 0;
  const walk = (
    node: XmlNode,
    inherited: { supports3857: boolean; bounds: WmsLayer["bounds"]; styles: WmsStyle[] },
  ) => {
    // 1.1.1 may list several, separated by spaces, in one element.
    const supports3857 =
      inherited.supports3857 ||
      children(node, crsTag).some((c) =>
        textOf(c)
          .split(/\s+/)
          .some((code) => WEB_MERCATOR.has(code.toUpperCase())),
      );
    const bounds = wgs84Box(node, v130) ?? inherited.bounds;
    const own = children(node, "Style").flatMap((s) => {
      const name = nameOf(s);
      return name ? [{ name, title: titleOf(s, name) }] : [];
    });
    // Before the list is made: a short document can mean a very long one.
    entries += 1 + inherited.styles.length + own.length;
    if (entries > MAX_WMS_ENTRIES) {
      throw new ProbeFailure(
        `This service lists too many layers and styles (over ${MAX_WMS_ENTRIES.toLocaleString("en")}).`,
      );
    }
    const styles = own.length > 0 ? [...inherited.styles, ...own] : inherited.styles;
    const name = nameOf(node);
    if (name) layers.push({ name, title: titleOf(node, name), styles, supports3857, bounds });
    for (const sub of children(node, "Layer")) walk(sub, { supports3857, bounds, styles });
  };
  for (const top of children(capability, "Layer")) {
    walk(top, { supports3857: false, bounds: null, styles: [] });
  }
  return { version, layers, formats, title };
}

/** WMS parameters the template sets; the service URL's own others are kept. */
const WMS_PARAMS = new Set([
  "service",
  "request",
  "version",
  "layers",
  "styles",
  "format",
  "transparent",
  "width",
  "height",
  "crs",
  "srs",
  "bbox",
]);

/** The service URL without the WMS parameters it may already carry. */
function serviceBase(serviceUrl: string): URL {
  const url = new URL(serviceUrl);
  for (const key of [...url.searchParams.keys()]) {
    if (WMS_PARAMS.has(key.toLowerCase())) url.searchParams.delete(key);
  }
  url.hash = "";
  return url;
}

/** The GetCapabilities request for a version. */
export function capabilitiesUrl(serviceUrl: string, version: "1.3.0" | "1.1.1"): string {
  const url = serviceBase(serviceUrl);
  url.searchParams.set("SERVICE", "WMS");
  url.searchParams.set("REQUEST", "GetCapabilities");
  url.searchParams.set("VERSION", version);
  return url.href;
}

/**
 * The GetMap template for EPSG:3857, 256 px, transparent. `{bbox-epsg-3857}`
 * stays literal: MapLibre fills it for unproxied layers, the proxy otherwise.
 */
export function wmsGetMapTemplate(
  serviceUrl: string,
  settings: {
    version: "1.3.0" | "1.1.1";
    layers: readonly string[];
    styles?: readonly string[] | undefined;
    format?: string | undefined;
  },
): string {
  const url = serviceBase(serviceUrl);
  const styles = settings.layers.map((_, i) => settings.styles?.[i] ?? "");
  const params: [string, string][] = [
    ["SERVICE", "WMS"],
    ["REQUEST", "GetMap"],
    ["VERSION", settings.version],
    ["LAYERS", settings.layers.join(",")],
    ["STYLES", styles.join(",")],
    ["FORMAT", settings.format ?? "image/png"],
    ["TRANSPARENT", "true"],
    ["WIDTH", "256"],
    ["HEIGHT", "256"],
    [settings.version === "1.3.0" ? "CRS" : "SRS", "EPSG:3857"],
  ];
  for (const [k, v] of params) url.searchParams.set(k, v);
  return `${url.href}&BBOX={bbox-epsg-3857}`;
}

function decodeText(bytes: Uint8Array): string {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 200));
  const encoding = /encoding=["']([A-Za-z0-9._-]+)["']/.exec(head)?.[1]?.toLowerCase();
  const latin = encoding === "iso-8859-1" || encoding === "latin1" || encoding === "windows-1252";
  return new TextDecoder(latin ? "latin1" : "utf-8").decode(bytes);
}

/** GetCapabilities, 1.3.0 first, then 1.1.1. */
export async function probeWms(
  fetcher: ProbeFetcher,
  serviceUrl: string,
  rules: ProbeRules | null = null,
): Promise<{ probe: ProbeResult; capabilities?: WmsCapabilities }> {
  let last: ProbeResult | undefined;
  for (const version of ["1.3.0", "1.1.1"] as const) {
    const r = await timed(async () => {
      const res = await get(fetcher, capabilitiesUrl(serviceUrl, version), rules, {
        accept: "application/vnd.ogc.wms_xml, text/xml, application/xml",
      });
      try {
        return { res, capabilities: parseWmsCapabilities(decodeText(res.body)) };
      } catch (e) {
        if (e instanceof ProbeFailure) {
          throw new ProbeFailure(
            e.message,
            res.status,
            res.headers.get("content-type") ?? undefined,
            res.body.byteLength,
          );
        }
        throw e;
      }
    });
    if (r.value) {
      const { res, capabilities } = r.value;
      const named = capabilities.layers.length;
      return {
        probe: {
          ok: true,
          status: res.status,
          contentType: res.headers.get("content-type") ?? undefined,
          bytes: res.body.byteLength,
          ms: r.ms,
          message: `WMS ${capabilities.version} with ${named} named layer${named === 1 ? "" : "s"}.`,
        },
        capabilities,
      };
    }
    last = failed(r.error, r.ms);
    // A refused document (entities) or a blocked address will not improve with 1.1.1.
    if (
      r.error instanceof OutboundError &&
      ["blocked_address", "bad_url", "timeout"].includes(r.error.code)
    ) {
      break;
    }
    if (r.error instanceof ProbeFailure && /entities/.test(r.error.message)) break;
  }
  return { probe: last ?? { ok: false, ms: 0, message: TEST_FAILED } };
}

// ---------------------------------------------------------------- TileJSON

export interface TileJsonInfo {
  kind: RemoteKind;
  template: string;
  minZoom?: number | undefined;
  maxZoom?: number | undefined;
  bounds?: [number, number, number, number] | undefined;
  attribution?: string | undefined;
  sourceLayers?: string[] | undefined;
  scheme?: "xyz" | "tms" | undefined;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const zoomOf = (v: unknown) =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 24 ? v : undefined;

function boundsOf(v: unknown): [number, number, number, number] | undefined {
  if (!Array.isArray(v) || v.length !== 4 || !v.every((n) => typeof n === "number")) {
    return undefined;
  }
  const [w, s, e, n] = v as number[];
  if (w === undefined || s === undefined || e === undefined || n === undefined) return undefined;
  if (Math.abs(w) > 180 || Math.abs(e) > 180 || Math.abs(s) > 90 || Math.abs(n) > 90 || s > n) {
    return undefined;
  }
  return [w, s, e, n];
}

function vectorLayerIds(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const ids = v.flatMap((l) =>
    isObj(l) && typeof l.id === "string" && l.id.trim() !== "" ? [l.id.slice(0, 200)] : [],
  );
  return ids.slice(0, MAX_SOURCE_LAYERS);
}

const RASTER_FORMATS = new Set(["png", "jpg", "jpeg", "webp", "gif"]);

/** Checks a TileJSON document; the template is made absolute against its URL. */
export function readTileJson(doc: unknown, tileJsonUrl: string): TileJsonInfo {
  if (!isObj(doc)) throw new ProbeFailure("Not a TileJSON document.");
  const tiles = doc.tiles;
  if (!Array.isArray(tiles) || typeof tiles[0] !== "string" || tiles[0] === "") {
    throw new ProbeFailure("The TileJSON has no tiles.");
  }
  const template = absoluteUrl(tiles[0], tileJsonUrl);
  if (!/^https?:\/\//i.test(template))
    throw new ProbeFailure("The TileJSON tile URL is not http(s).");
  const sourceLayers = vectorLayerIds(doc.vector_layers);
  const format = typeof doc.format === "string" ? doc.format.toLowerCase() : undefined;
  const kind: RemoteKind =
    sourceLayers !== undefined || format === "pbf" || format === "mvt"
      ? "vector"
      : format && RASTER_FORMATS.has(format)
        ? "raster"
        : /\.(pbf|mvt)(\?|$)/i.test(template)
          ? "vector"
          : "raster";
  return {
    kind,
    template,
    minZoom: zoomOf(doc.minzoom),
    maxZoom: zoomOf(doc.maxzoom),
    bounds: boundsOf(doc.bounds),
    attribution:
      typeof doc.attribution === "string" && doc.attribution.trim() !== ""
        ? doc.attribution.slice(0, 1000)
        : undefined,
    sourceLayers: kind === "vector" ? (sourceLayers ?? []) : undefined,
    scheme: doc.scheme === "tms" ? "tms" : undefined,
  };
}

export async function probeTileJson(
  fetcher: ProbeFetcher,
  url: string,
  rules: ProbeRules | null = null,
): Promise<{ probe: ProbeResult; info?: TileJsonInfo }> {
  const r = await timed(async () => {
    const res = await get(fetcher, url, rules, { accept: "application/json" });
    let json: unknown;
    try {
      json = JSON.parse(new TextDecoder().decode(res.body));
    } catch {
      throw new ProbeFailure(
        "The response is not JSON.",
        res.status,
        res.headers.get("content-type") ?? undefined,
        res.body.byteLength,
      );
    }
    return { res, info: readTileJson(json, url) };
  });
  if (!r.value) return { probe: failed(r.error, r.ms) };
  const { res, info } = r.value;
  return {
    probe: {
      ok: true,
      status: res.status,
      contentType: res.headers.get("content-type") ?? undefined,
      bytes: res.body.byteLength,
      ms: r.ms,
      message: `TileJSON with ${info.kind} tiles.`,
    },
    info,
  };
}

// ---------------------------------------------------------------- PMTiles

export interface PmtilesInfo {
  kind: RemoteKind;
  tileType: "mvt" | "png" | "jpeg" | "webp";
  minZoom: number;
  maxZoom: number;
  bounds?: [number, number, number, number] | undefined;
  attribution?: string | undefined;
  sourceLayers?: string[] | undefined;
}

const TILE_TYPES: Record<number, PmtilesInfo["tileType"]> = {
  1: "mvt",
  2: "png",
  3: "jpeg",
  4: "webp",
};

/** Decompresses metadata with an output cap, so a small file cannot expand without bound. */
function inflate(bytes: Uint8Array, code: number): Uint8Array {
  const limit = { maxOutputLength: MAX_METADATA_BYTES };
  try {
    switch (code) {
      case 0:
      case 1:
        return bytes;
      case 2:
        return new Uint8Array(zlib.gunzipSync(bytes, limit));
      case 3:
        return new Uint8Array(zlib.brotliDecompressSync(bytes, limit));
      case 4:
        return new Uint8Array(zlib.zstdDecompressSync(bytes, limit));
      default:
        throw new Error("unknown compression");
    }
  } catch {
    throw new ProbeFailure("The PMTiles metadata could not be read.");
  }
}

/** Header and metadata of a PMTiles v3 file, read by range. */
export async function probePmtiles(
  fetcher: ProbeFetcher,
  url: string,
  rules: ProbeRules | null = null,
): Promise<{ probe: ProbeResult; info?: PmtilesInfo }> {
  const r = await timed(async () => {
    const res = await get(fetcher, url, rules, {
      range: { offset: 0, length: HEADER_BYTES },
      accept: "application/octet-stream, */*;q=0.5",
    });
    let header: ReturnType<typeof parseHeader>;
    try {
      header = parseHeader(res.body.subarray(0, HEADER_BYTES));
    } catch {
      throw new ProbeFailure(
        "Not a PMTiles version 3 file.",
        res.status,
        res.headers.get("content-type") ?? undefined,
        res.body.byteLength,
      );
    }
    const tileType = TILE_TYPES[header.tileType];
    if (!tileType) {
      throw new ProbeFailure(`The PMTiles file holds tiles of a type ${APP_NAME} cannot serve.`);
    }
    if (header.rootDirectoryLength > REMOTE_DIRECTORY_MAX_BYTES) {
      throw new ProbeFailure(
        `The PMTiles file's directory is too large (over ${REMOTE_DIRECTORY_MAX_BYTES / 1024 ** 2} MB).`,
      );
    }
    let metadata: Record<string, unknown> = {};
    if (header.metadataLength > 0) {
      if (header.metadataLength > MAX_METADATA_BYTES) {
        throw new ProbeFailure("The PMTiles metadata is too large.");
      }
      const m = await get(fetcher, url, rules, {
        range: { offset: header.metadataOffset, length: header.metadataLength },
        accept: "application/octet-stream, */*;q=0.5",
      });
      try {
        const parsed: unknown = JSON.parse(
          new TextDecoder().decode(
            inflate(m.body.subarray(0, header.metadataLength), header.internalCompression),
          ),
        );
        if (isObj(parsed)) metadata = parsed;
      } catch (e) {
        if (e instanceof ProbeFailure) throw e;
        throw new ProbeFailure("The PMTiles metadata is not JSON.");
      }
    }
    const kind: RemoteKind = tileType === "mvt" ? "vector" : "raster";
    const bounds = boundsOf(header.bounds);
    const info: PmtilesInfo = {
      kind,
      tileType,
      minZoom: Math.min(header.minZoom, 24),
      maxZoom: Math.min(Math.max(header.maxZoom, header.minZoom), 24),
      bounds: bounds && !bounds.every((v) => v === 0) ? bounds : undefined,
      attribution:
        typeof metadata.attribution === "string" && metadata.attribution.trim() !== ""
          ? metadata.attribution.slice(0, 1000)
          : undefined,
      sourceLayers: kind === "vector" ? (vectorLayerIds(metadata.vector_layers) ?? []) : undefined,
    };
    return { res, info };
  });
  if (!r.value) return { probe: failed(r.error, r.ms) };
  const { res, info } = r.value;
  return {
    probe: {
      ok: true,
      status: res.status,
      contentType: res.headers.get("content-type") ?? undefined,
      bytes: res.body.byteLength,
      ms: r.ms,
      message: `PMTiles with ${info.tileType} tiles, zoom ${info.minZoom} to ${info.maxZoom}.`,
    },
    info,
  };
}

// ---------------------------------------------------------------- all protocols

const definedOnly = <T extends Record<string, unknown>>(o: T): Partial<T> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;

/**
 * Probes the source and derives the layer's kind, template and options. The
 * admin's options win over what the source says, except the PMTiles tile
 * type, which only the file knows. A failed probe still derives what the
 * input alone allows (proxy off: the layer is saved with a warning).
 */
export async function probeRemote(
  fetcher: ProbeFetcher,
  input: ProbeInput,
): Promise<{ probe: ProbeResult; derived: Derived }> {
  const { protocol, url, options, rules } = input;
  switch (protocol) {
    case "xyz":
    case "vector_xyz": {
      const kind: RemoteKind = protocol === "xyz" ? "raster" : "vector";
      const scheme = url.includes("{-y}") ? "tms" : options.scheme;
      const probe = await probeXyz(fetcher, url, kind, {
        minZoom: options.minZoom,
        scheme: url.includes("{-y}") ? undefined : scheme,
        rules,
      });
      return {
        probe,
        derived: {
          kind,
          urlTemplate: url,
          options: definedOnly({ ...options, scheme }) as RemoteOptions,
          ...(kind === "vector" ? { sourceLayers: options.sourceLayers ?? [] } : {}),
        },
      };
    }
    case "wms": {
      const { probe, capabilities } = await probeWms(fetcher, url, rules);
      const version = options.wmsVersion ?? capabilities?.version ?? "1.3.0";
      let wmsLayers = options.wmsLayers;
      let failure: string | undefined;
      if (capabilities) {
        if (!wmsLayers) {
          const first = capabilities.layers.find((l) => l.supports3857);
          wmsLayers = first ? [first.name] : undefined;
        } else {
          const known = new Map(capabilities.layers.map((l) => [l.name, l]));
          const unknown = wmsLayers.filter((n) => !known.has(n));
          const no3857 = wmsLayers.filter((n) => known.get(n)?.supports3857 === false);
          if (unknown.length > 0) failure = `The WMS has no layer named ${unknown.join(", ")}.`;
          else if (no3857.length > 0) {
            failure = `The WMS does not offer ${no3857.join(", ")} in EPSG:3857.`;
          }
        }
      }
      const wmsFormat =
        options.wmsFormat ??
        (capabilities && !capabilities.formats.includes("image/png")
          ? capabilities.formats.find((f) => f.startsWith("image/"))
          : undefined) ??
        "image/png";
      if (capabilities && !failure && !capabilities.formats.includes(wmsFormat)) {
        failure = `The WMS does not offer the format ${wmsFormat}.`;
      }
      const bounds =
        options.bounds ??
        (capabilities && wmsLayers
          ? unionBounds(
              wmsLayers.map((n) => capabilities.layers.find((l) => l.name === n)?.bounds ?? null),
            )
          : undefined);
      const derivedOptions = definedOnly({
        ...options,
        wmsVersion: version,
        wmsLayers,
        wmsFormat,
        bounds,
        attribution: options.attribution,
      }) as RemoteOptions;
      return {
        probe: failure ? { ...probe, ok: false, message: failure } : probe,
        derived: {
          kind: "raster",
          urlTemplate: wmsLayers
            ? wmsGetMapTemplate(url, {
                version,
                layers: wmsLayers,
                styles: options.wmsStyles,
                format: wmsFormat,
              })
            : "",
          options: derivedOptions,
          ...(capabilities ? { layers: capabilities.layers, formats: capabilities.formats } : {}),
        },
      };
    }
    case "tilejson": {
      const { probe, info } = await probeTileJson(fetcher, url, rules);
      const kind: RemoteKind = info?.kind ?? (options.sourceLayers?.length ? "vector" : "raster");
      const sourceLayers = options.sourceLayers ?? info?.sourceLayers;
      return {
        probe,
        derived: {
          kind,
          // Without the document, the TileJSON URL stands in: unproxied styles use only it.
          urlTemplate: info?.template ?? url,
          options: definedOnly({
            minZoom: info?.minZoom,
            maxZoom: info?.maxZoom,
            bounds: info?.bounds,
            attribution: info?.attribution,
            scheme: info?.scheme,
            ...options,
            sourceLayers: kind === "vector" ? (sourceLayers ?? []) : undefined,
          }) as RemoteOptions,
          ...(kind === "vector" ? { sourceLayers: sourceLayers ?? [] } : {}),
        },
      };
    }
    case "pmtiles": {
      const { probe, info } = await probePmtiles(fetcher, url, rules);
      const tileType = info?.tileType ?? options.tileType;
      const kind: RemoteKind = tileType
        ? tileType === "mvt"
          ? "vector"
          : "raster"
        : options.sourceLayers?.length
          ? "vector"
          : "raster";
      const sourceLayers = options.sourceLayers ?? info?.sourceLayers;
      return {
        probe,
        derived: {
          kind,
          urlTemplate: url,
          options: definedOnly({
            minZoom: info?.minZoom,
            maxZoom: info?.maxZoom,
            bounds: info?.bounds,
            attribution: info?.attribution,
            ...options,
            tileType,
            sourceLayers: kind === "vector" ? (sourceLayers ?? []) : undefined,
          }) as RemoteOptions,
          ...(kind === "vector" ? { sourceLayers: sourceLayers ?? [] } : {}),
        },
      };
    }
  }
}

function unionBounds(
  list: (WmsLayer["bounds"] | null)[],
): [number, number, number, number] | undefined {
  const known = list.filter((b): b is [number, number, number, number] => b !== null);
  if (known.length === 0 || known.length !== list.length) return undefined;
  return boundsOf([
    Math.min(...known.map((b) => b[0])),
    Math.min(...known.map((b) => b[1])),
    Math.max(...known.map((b) => b[2])),
    Math.max(...known.map((b) => b[3])),
  ]);
}
