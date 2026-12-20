/**
 * Assembles a MapLibre style document from a basemap and kartaCMS layers
 * (D-027, D-028, D-031). Pure: no I/O, the input is never mutated.
 *
 * Namespacing: each kartaCMS layer gets one vector source `karta:<slug>`, and
 * each of its style layers the id `karta:<slug>:<local id>`, reading the MVT
 * layer named after the slug. Our layers are drawn above the basemap, in the
 * order given.
 */
import type {
  LayerSpecification,
  SourceSpecification,
  SpriteSpecification,
  StyleSpecification,
  VectorSourceSpecification,
} from "@maplibre/maplibre-gl-style-spec";
import type { AssembleInput, BaseStyle, StyledLayer } from "./types.js";

export const KARTA_PREFIX = "karta:";

/** Web Mercator's latitude limit. */
const MAX_LAT = 85.051129;
/** Zoom used when the extent is a single point (or tiny). */
const POINT_ZOOM = 14;

export function assembleStyle(input: AssembleInput): StyleSpecification {
  const ours = buildOurs(input.layers);
  const style = baseDocument(input.base);

  // A basemap cannot legitimately use our ids; on a collision, the basemap's give way.
  renameCollisions(style, ours);

  Object.assign(style.sources, ours.sources);
  style.layers.push(...ours.layers);

  // When our layers include a `symbol` layer and the base has no `glyphs`, we
  // leave it: kartaCMS's own glyphs arrive with the "glyphs" step later, and
  // inventing a URL here would only produce failing requests.

  // The preview is about the layer: when the layers' extent is known, the
  // view fits it, overriding any center/zoom the basemap style carries.
  const fit = fitExtent(input.layers);
  if (fit) {
    style.center = fit.center;
    style.zoom = fit.zoom;
  }

  style.name = input.name;
  style.metadata = {
    ...(isPlainObject(style.metadata) ? style.metadata : {}),
    "karta:basemap": input.base.kind === "none" ? null : input.base.basemap.id,
    "karta:basemapStatus": basemapStatus(input.base),
  };
  return style;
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
      const source: SourceSpecification = {
        type: "raster",
        tiles: [base.basemap.url],
        tileSize: 256,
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
 * A deep copy of the remote style with every relative URL made absolute
 * against the URL it was fetched from. Its sources, layers, sprite, glyphs,
 * light, sky, terrain, projection and transition are kept as they are.
 */
function vectorBase(remote: StyleSpecification, styleUrl: string): StyleSpecification {
  const style = structuredClone(remote);
  style.version = 8;
  if (!isPlainObject(style.sources)) style.sources = {};
  if (!Array.isArray(style.layers)) style.layers = [];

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
}

function buildOurs(layers: StyledLayer[]): Ours {
  const ours: Ours = { sources: {}, layers: [] };
  for (const { layer, spec, tilesUrl } of layers) {
    const sourceId = `${KARTA_PREFIX}${layer.slug}`;
    const bounds = validExtent(layer.extent);
    const source: VectorSourceSpecification = {
      type: "vector",
      tiles: [tilesUrl],
      minzoom: layer.minZoom,
      maxzoom: layer.maxZoom,
      ...(bounds ? { bounds: clampBounds(bounds) } : {}),
      ...(layer.attribution ? { attribution: layer.attribution } : {}),
    };
    ours.sources[sourceId] = source;

    for (const styleLayer of spec.layers) {
      // Defensive: a layer style never names its source; ours always wins.
      const {
        source: _s,
        "source-layer": _sl,
        ...rest
      } = structuredClone(styleLayer) as Record<string, unknown> & { id: string; type: string };
      const id = `${sourceId}:${rest.id}`;
      // A background layer has no source; anything else reads our tiles.
      const assembled =
        rest.type === "background"
          ? { ...rest, id }
          : { ...rest, id, source: sourceId, "source-layer": layer.slug };
      ours.layers.push(assembled as unknown as LayerSpecification);
    }
  }
  return ours;
}

/** Renames basemap sources and layers whose ids are taken by ours. */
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
    if (id in ours.sources) sourceRenames.set(id, freshId(id));
  }
  if (sourceRenames.size > 0) {
    const sources: StyleSpecification["sources"] = {};
    for (const [id, src] of Object.entries(style.sources)) {
      sources[sourceRenames.get(id) ?? id] = src;
    }
    style.sources = sources;
  }

  const ourLayerIds = new Set(ours.layers.map((l) => l.id));
  for (const layer of style.layers) {
    const l = layer as { id: string; source?: unknown };
    if (ourLayerIds.has(l.id)) l.id = freshId(l.id);
    if (typeof l.source === "string") {
      const renamed = sourceRenames.get(l.source);
      if (renamed) l.source = renamed;
    }
  }
}

// ---------------------------------------------------------------- the view

type Extent = [number, number, number, number];

function validExtent(extent: number[] | null | undefined): Extent | undefined {
  if (extent?.length !== 4) return undefined;
  if (!extent.every((v) => Number.isFinite(v))) return undefined;
  const [w, s, e, n] = extent as Extent;
  if (s > n) return undefined;
  return [w, s, e, n];
}

function clampBounds([w, s, e, n]: Extent): Extent {
  const lon = (v: number) => Math.max(-180, Math.min(180, v));
  const lat = (v: number) => Math.max(-90, Math.min(90, v));
  return [lon(w), lat(s), lon(e), lat(n)];
}

const mercY = (lat: number) => {
  const phi = (Math.max(-MAX_LAT, Math.min(MAX_LAT, lat)) * Math.PI) / 180;
  return Math.log(Math.tan(Math.PI / 4 + phi / 2));
};
const invMercY = (y: number) => ((2 * Math.atan(Math.exp(y)) - Math.PI / 2) * 180) / Math.PI;

/**
 * Center and zoom that fit the union of the layers' extents in a 512 px
 * viewport (MapLibre's 512 px world at zoom 0), with a little padding.
 * Undefined when no layer has a known extent.
 */
export function fitExtent(
  layers: StyledLayer[],
): { center: [number, number]; zoom: number } | undefined {
  let union: Extent | undefined;
  let maxZoom = 0;
  for (const { layer } of layers) {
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
