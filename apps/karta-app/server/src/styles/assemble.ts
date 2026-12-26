/**
 * Assembles a MapLibre style document from a basemap and kartaCMS layers
 * (D-027, D-028, D-031). Pure: no I/O, the input is never mutated.
 *
 * Namespacing: each kartaCMS layer gets one source `karta:<slug>`, and each of
 * its style layers the id `karta:<slug>:<local id>`. Local layers read the MVT
 * layer named after the slug; vector remote layers keep their own
 * `source-layer`, and raster layers have none (D-095). Our layers are drawn
 * above the basemap, in the order given, or below its names or buildings (D-205).
 */
import { joinFilters } from "@karta/job-types/map-filter";
import {
  type Below,
  placeBelow,
  sceneStyle,
  styleBasemap,
  TERRAIN_SOURCE,
} from "@karta/job-types/map-scene";
import type {
  LayerSpecification,
  SourceSpecification,
  SpriteSpecification,
  StyleSpecification,
  VectorSourceSpecification,
} from "@maplibre/maplibre-gl-style-spec";
import { servedExtent, zoomRange } from "../ogc/tileset.js";
import { applyOpacity } from "./opacity.js";
import type { AssembleInput, BaseStyle, SpriteEntry, StyleAssets, StyledLayer } from "./types.js";

export const KARTA_PREFIX = "karta:";

/** Web Mercator's latitude limit. */
const MAX_LAT = 85.051129;
/** Zoom used when the extent is a single point (or tiny). */
const POINT_ZOOM = 14;

export function assembleStyle(input: AssembleInput): StyleSpecification {
  const ours = buildOurs(input.layers);
  const style = baseDocument(input.base);
  style.layers = styleBasemap(style.layers, input.basemapLook);

  // A basemap cannot legitimately use our ids: the basemap's give way.
  renameCollisions(style, ours);

  Object.assign(style.sources, ours.sources);
  style.layers = arranged(style.layers, ours);
  Object.assign(style, sceneStyle(input.scene));
  if (input.terrain) {
    style.sources[TERRAIN_SOURCE] = input.terrain.source;
    style.terrain = { source: TERRAIN_SOURCE, exaggeration: input.terrain.exaggeration };
  }

  // Sprites: the basemap's, then one entry per built sprite set (D-063).
  const sprite = mergeSprites(style.sprite, input.assets?.sprites ?? []);
  if (sprite.length > 0) style.sprite = sprite;
  else delete style.sprite;

  // Glyphs: a vector basemap keeps its own (D-028); otherwise kartaCMS's (D-064).
  if (typeof style.glyphs !== "string" && input.assets) style.glyphs = input.assets.glyphs;

  // A saved view wins (D-068). Otherwise, when the layers' extent is known,
  // the view fits it, overriding any center/zoom the basemap style carries.
  if (input.view) {
    style.center = [...input.view.center];
    style.zoom = input.view.zoom;
    style.bearing = input.view.bearing;
    style.pitch = input.view.pitch;
  } else {
    const visible = input.layers.filter((l) => l.visible !== false).map((l) => l.layer);
    const fit = fitExtent(visible) ?? fitExtent(input.layers.map((l) => l.layer));
    if (fit) {
      style.center = fit.center;
      style.zoom = fit.zoom;
    }
  }

  style.name = input.name;
  style.metadata = {
    ...(isPlainObject(style.metadata) ? style.metadata : {}),
    "karta:basemap": input.base.kind === "none" ? null : input.base.basemap.id,
    "karta:basemapStatus": basemapStatus(input.base),
    "karta:fonts": usableFonts(input.base, style, input.assets),
    ...input.metadata,
  };
  return style;
}

/**
 * The basemap's sprite as multi-sprite entries (a single URL becomes the
 * entry `default`, whose images MapLibre names without a prefix), then ours.
 * A basemap entry whose id we use gives way.
 */
export function mergeSprites(
  base: SpriteSpecification | undefined,
  ours: readonly SpriteEntry[],
): SpriteEntry[] {
  const taken = new Set(ours.map((s) => s.id));
  const entries: SpriteEntry[] = [];
  if (typeof base === "string") entries.push({ id: "default", url: base });
  if (Array.isArray(base)) {
    for (const e of base) {
      if (isPlainObject(e) && typeof e.id === "string" && typeof e.url === "string") {
        if (!taken.has(e.id)) entries.push({ id: e.id, url: e.url });
      }
    }
  }
  return [...entries, ...ours.map((s) => ({ ...s }))];
}

/**
 * Font-stack names a style can use in `text-font` (read by the editor): with a
 * vector basemap, the fonts its layers use, since its glyph server is the one
 * asked; otherwise the fonts kartaCMS serves.
 */
function usableFonts(
  base: BaseStyle,
  style: StyleSpecification,
  assets: StyleAssets | undefined,
): string[] {
  if (base.kind !== "vector") return [...(assets?.fonts ?? [])];
  const fonts = new Set<string>();
  for (const layer of style.layers) {
    if (layer.id.startsWith(KARTA_PREFIX)) continue;
    const layout = (layer as { layout?: Record<string, unknown> }).layout;
    if (isPlainObject(layout)) collectFonts(layout["text-font"], fonts);
  }
  return [...fonts].sort((a, b) => a.localeCompare(b));
}

/** Expression operators that can hold a font list somewhere inside them. */
const OPERATORS = new Set([
  "literal",
  "get",
  "has",
  "step",
  "match",
  "case",
  "coalesce",
  "interpolate",
  "let",
  "var",
  "concat",
  "at",
  "format",
  "zoom",
  "to-string",
]);

/** Font names in a `text-font` value: a list, ["literal", list], stops, or an expression. */
function collectFonts(value: unknown, into: Set<string>): void {
  if (Array.isArray(value)) {
    const [head] = value;
    if (head === "literal") {
      collectFonts(value[1], into);
      return;
    }
    if (typeof head === "string" && OPERATORS.has(head)) {
      // An expression: font lists sit in its literal arguments.
      for (const arg of value.slice(1)) {
        if (Array.isArray(arg)) collectFonts(arg, into);
      }
      return;
    }
    if (value.every((v) => typeof v === "string")) {
      for (const v of value) into.add(v);
      return;
    }
    for (const v of value) collectFonts(v, into);
    return;
  }
  if (isPlainObject(value) && Array.isArray(value.stops)) {
    for (const stop of value.stops) {
      if (Array.isArray(stop)) collectFonts(stop[1], into);
    }
  }
}

function basemapStatus(base: BaseStyle): "ok" | "unavailable" | "none" {
  if (base.kind !== "none") return "ok";
  return base.reason === "unavailable" ? "unavailable" : "none";
}

// ---------------------------------------------------------------- the base

function baseDocument(base: BaseStyle): StyleSpecification {
  switch (base.kind) {
    case "vector":
      return vectorBase(base.style, base.styleUrl);
    case "raster": {
      // `{-y}` (a TMS row, as Leaflet and OpenLayers write it) is MapLibre's scheme "tms".
      const tms = base.basemap.url.includes("{-y}");
      const source: SourceSpecification = {
        type: "raster",
        tiles: [tms ? base.basemap.url.replaceAll("{-y}", "{y}") : base.basemap.url],
        tileSize: 256,
        ...(tms ? { scheme: "tms" as const } : {}),
        ...(base.basemap.attribution ? { attribution: base.basemap.attribution } : {}),
      };
      return {
        version: 8,
        sources: { basemap: source },
        layers: [{ id: "basemap", type: "raster", source: "basemap" }],
      };
    }
    case "none":
      return { version: 8, sources: {}, layers: [] };
  }
}

/**
 * Takes the `karta:` keys out of the metadata of a remote style, one of its sources
 * or layers: they are Karta's own words, which the viewer trusts (D-223).
 */
function silence(part: unknown): void {
  if (!isPlainObject(part) || !isPlainObject(part.metadata)) return;
  for (const key of Object.keys(part.metadata)) {
    if (key.startsWith(KARTA_PREFIX)) delete part.metadata[key];
  }
}

/**
 * A deep copy of the remote style with every relative URL made absolute
 * against the URL it was fetched from. Its sources, layers, sprite, glyphs,
 * light, sky, terrain, projection and transition are kept as they are.
 */
function vectorBase(remote: StyleSpecification, styleUrl: string): StyleSpecification {
  const style = structuredClone(remote);
  style.version = 8;
  if (!isPlainObject(style.sources)) style.sources = {};
  if (!Array.isArray(style.layers)) style.layers = [];
  silence(style);
  for (const part of [...Object.values(style.sources), ...style.layers]) silence(part);

  const abs = (u: string) => absoluteUrl(u, styleUrl);
  if (typeof style.glyphs === "string") style.glyphs = abs(style.glyphs);
  if (style.sprite !== undefined) style.sprite = absoluteSprite(style.sprite, abs);

  for (const source of Object.values(style.sources)) {
    if (!isPlainObject(source)) continue;
    const s = source as Record<string, unknown>;
    if (typeof s.url === "string") s.url = abs(s.url);
    if (Array.isArray(s.tiles)) {
      s.tiles = s.tiles.map((t) => (typeof t === "string" ? abs(t) : t));
    }
    if (typeof s.data === "string") s.data = abs(s.data);
    if (Array.isArray(s.urls)) {
      // video sources
      s.urls = s.urls.map((t) => (typeof t === "string" ? abs(t) : t));
    }
  }
  return style;
}

function absoluteSprite(
  sprite: SpriteSpecification,
  abs: (u: string) => string,
): SpriteSpecification {
  if (typeof sprite === "string") return abs(sprite);
  if (Array.isArray(sprite)) {
    return sprite.map((s) =>
      isPlainObject(s) && typeof s.url === "string" ? { ...s, url: abs(s.url) } : s,
    );
  }
  return sprite;
}

/** Any scheme (https:, mapbox:, pmtiles:, ...) counts as already absolute. */
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/**
 * Resolves `url` against `base`, keeping `{z}`, `{fontstack}` and similar
 * placeholders intact (the URL parser would percent-encode the braces).
 */
export function absoluteUrl(url: string, base: string): string {
  if (HAS_SCHEME.test(url)) return url;
  const placeholders: string[] = [];
  const masked = url.replace(/\{[^{}]*\}/g, (m) => {
    placeholders.push(m);
    return `__karta_tpl_${placeholders.length - 1}__`;
  });
  let resolved: string;
  try {
    resolved = new URL(masked, base).href;
  } catch {
    return url;
  }
  return resolved.replace(/__karta_tpl_(\d+)__/g, (_, i: string) => placeholders[Number(i)] ?? "");
}

// ---------------------------------------------------------------- ours

interface Ours {
  sources: Record<string, SourceSpecification>;
  layers: LayerSpecification[];
  /** The place of those that aren't above the whole basemap. */
  below: Map<LayerSpecification, Below>;
}

/** The id of one of our style layers in an assembled style. */
export function ourLayerId(slug: string, localId: string): string {
  return `${KARTA_PREFIX}${slug}:${localId}`;
}

function buildOurs(layers: StyledLayer[]): Ours {
  const ours: Ours = { sources: {}, layers: [], below: new Map() };
  for (const {
    layer,
    spec,
    tilesUrl,
    source,
    visible = true,
    opacity = 1,
    filter,
    below,
  } of layers) {
    const sourceId = `${KARTA_PREFIX}${layer.slug}`;
    ours.sources[sourceId] = source ?? vectorSource(layer, tilesUrl);
    const raster = layer.kind === "raster";
    // A vector remote layer reads the layers its tiles hold; ours read the slug.
    const sourceLayers = layer.remote ? (layer.remote.options.sourceLayers ?? []) : undefined;

    for (const styleLayer of spec.layers) {
      // Defensive: a layer style never names its source; ours always wins.
      const {
        source: _s,
        "source-layer": ownSourceLayer,
        ...rest
      } = structuredClone(styleLayer) as Record<string, unknown> & { id: string; type: string };
      const id = ourLayerId(layer.slug, rest.id);
      let sourceLayer: string = layer.slug;
      if (sourceLayers) {
        sourceLayer =
          typeof ownSourceLayer === "string" ? ownSourceLayer : (sourceLayers[0] ?? layer.slug);
      }
      // A background layer has no source; a raster layer no source-layer.
      let assembled: Record<string, unknown> & { type: string } =
        rest.type === "background"
          ? { ...rest, id }
          : raster
            ? { ...rest, id, source: sourceId }
            : { ...rest, id, source: sourceId, "source-layer": sourceLayer };
      // A background has no features to filter (D-175).
      if (filter && rest.type !== "background") {
        assembled = { ...assembled, filter: joinFilters(assembled.filter, filter) };
      }
      // A hidden map layer stays in the style, switched off (D-068).
      if (!visible) {
        const layout = isPlainObject(assembled.layout) ? assembled.layout : {};
        assembled = { ...assembled, layout: { ...layout, visibility: "none" } };
      }
      assembled = applyOpacity(assembled, opacity);
      const drawn = assembled as unknown as LayerSpecification;
      ours.layers.push(drawn);
      if (below) ours.below.set(drawn, below);
    }
  }
  return ours;
}

/** The basemap's layers with ours among them, each at its place (D-205). */
function arranged(base: LayerSpecification[], ours: Ours): LayerSpecification[] {
  const at = (below: Below | null) =>
    ours.layers.filter((layer) => (ours.below.get(layer) ?? null) === below);
  const buildings = placeBelow(base, "buildings");
  const names = placeBelow(base, "names");
  return [
    ...base.slice(0, buildings),
    ...at("buildings"),
    ...base.slice(buildings, names),
    ...at("names"),
    ...base.slice(names),
    ...at(null),
  ];
}

/** kartaCMS's own vector tiles of a layer. */
function vectorSource(layer: StyledLayer["layer"], tilesUrl: string): VectorSourceSpecification {
  // A published layer's zooms and bounds come from its build (D-079).
  const { min, max } = zoomRange(layer);
  const bounds = validExtent(servedExtent(layer));
  return {
    type: "vector",
    tiles: [tilesUrl],
    minzoom: min,
    maxzoom: max,
    ...(bounds ? { bounds: clampBounds(bounds) } : {}),
    ...(layer.attribution ? { attribution: layer.attribution } : {}),
  };
}

/**
 * Renames basemap sources and layers whose ids are taken by ours, or look like ours:
 * what is named `karta:` counts as a layer of the map (D-223).
 */
function renameCollisions(style: StyleSpecification, ours: Ours): void {
  const taken = new Set<string>([
    ...Object.keys(style.sources),
    ...style.layers.map((l) => l.id),
    ...Object.keys(ours.sources),
    ...ours.layers.map((l) => l.id),
  ]);
  const freshId = (id: string) => {
    let n = 1;
    let candidate = `basemap:${id}`;
    while (taken.has(candidate)) candidate = `basemap:${id}~${++n}`;
    taken.add(candidate);
    return candidate;
  };

  const sourceRenames = new Map<string, string>();
  for (const id of Object.keys(style.sources)) {
    if (id in ours.sources || id.startsWith(KARTA_PREFIX)) sourceRenames.set(id, freshId(id));
  }
  if (sourceRenames.size > 0) {
    const sources: StyleSpecification["sources"] = {};
    for (const [id, src] of Object.entries(style.sources)) {
      sources[sourceRenames.get(id) ?? id] = src;
    }
    style.sources = sources;
    const ground = style.terrain && sourceRenames.get(style.terrain.source);
    if (style.terrain && ground) style.terrain.source = ground;
  }

  const ourLayerIds = new Set(ours.layers.map((l) => l.id));
  for (const layer of style.layers) {
    const l = layer as { id: string; source?: unknown };
    if (ourLayerIds.has(l.id) || l.id.startsWith(KARTA_PREFIX)) l.id = freshId(l.id);
    if (typeof l.source === "string") {
      const renamed = sourceRenames.get(l.source);
      if (renamed) l.source = renamed;
    }
  }
}

// ---------------------------------------------------------------- the view

type Extent = [number, number, number, number];

export function validExtent(extent: readonly number[] | null | undefined): Extent | undefined {
  if (extent?.length !== 4) return undefined;
  if (!extent.every((v) => Number.isFinite(v))) return undefined;
  const [w, s, e, n] = extent as Extent;
  if (s > n) return undefined;
  return [w, s, e, n];
}

export function clampBounds([w, s, e, n]: Extent): Extent {
  const lon = (v: number) => Math.max(-180, Math.min(180, v));
  const lat = (v: number) => Math.max(-90, Math.min(90, v));
  return [lon(w), lat(s), lon(e), lat(n)];
}

const mercY = (lat: number) => {
  const phi = (Math.max(-MAX_LAT, Math.min(MAX_LAT, lat)) * Math.PI) / 180;
  return Math.log(Math.tan(Math.PI / 4 + phi / 2));
};
const invMercY = (y: number) => ((2 * Math.atan(Math.exp(y)) - Math.PI / 2) * 180) / Math.PI;

/** What the fit needs to know about a layer. */
export interface FitInput {
  extent: number[] | null | undefined;
  maxZoom: number;
}

/**
 * Center and zoom that fit the union of the layers' extents in a 512 px
 * viewport (MapLibre's 512 px world at zoom 0), with a little padding.
 * Undefined when no layer has a known extent.
 */
export function fitExtent(
  layers: readonly FitInput[],
): { center: [number, number]; zoom: number } | undefined {
  let union: Extent | undefined;
  let maxZoom = 0;
  for (const layer of layers) {
    const ext = validExtent(layer.extent);
    if (!ext) continue;
    let [w, s, e, n] = clampBounds(ext);
    if (e < w) e += 360; // crosses the antimeridian
    maxZoom = Math.max(maxZoom, layer.maxZoom);
    union = union
      ? [Math.min(union[0], w), Math.min(union[1], s), Math.max(union[2], e), Math.max(union[3], n)]
      : [w, s, e, n];
  }
  if (!union) return undefined;

  const [w, s, e, n] = union;
  const lonSpan = Math.min(360, e - w);
  const ySpan = mercY(n) - mercY(s);
  let lon = (w + e) / 2;
  if (lon > 180) lon -= 360;
  const lat = invMercY((mercY(n) + mercY(s)) / 2);

  const padding = 0.9;
  const zoomX = lonSpan > 0 ? Math.log2((360 / lonSpan) * padding) : Infinity;
  const zoomY = ySpan > 0 ? Math.log2(((2 * Math.PI) / ySpan) * padding) : Infinity;
  let zoom = Math.min(zoomX, zoomY);
  if (!Number.isFinite(zoom)) zoom = POINT_ZOOM;
  zoom = Math.max(0, Math.min(zoom, POINT_ZOOM, maxZoom > 0 ? maxZoom : POINT_ZOOM));

  const round = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;
  return { center: [round(lon, 6), round(lat, 6)], zoom: round(zoom, 2) };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
