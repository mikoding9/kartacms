/**
 * Contracts of the style service: assembling a MapLibre style from a basemap
 * and kartaCMS layers (D-027, D-028). Implemented in src/styles/assemble.ts and
 * src/styles/basemap-cache.ts.
 */
import type { BasemapLook, MapScene } from "@karta/job-types/map-design";
import type { MapFilterExpression } from "@karta/job-types/map-filter";
import type { Below } from "@karta/job-types/map-scene";
import type {
  RasterDEMSourceSpecification,
  SourceSpecification,
  StyleSpecification,
} from "@maplibre/maplibre-gl-style-spec";
import type { CachedLayer } from "../catalog/cache.js";
import type { LayerStyleSpec } from "../registry/starting-styles.js";

export interface Basemap {
  id: string;
  name: string;
  type: "vector_style" | "raster_tiles";
  /** vector_style: URL of a MapLibre style. raster_tiles: an XYZ URL template with {z}/{x}/{y}. */
  url: string;
  attribution: string | null;
  isDefault: boolean;
}

/** One kartaCMS layer to draw, with its style and where its tiles are. */
export interface StyledLayer {
  layer: CachedLayer;
  spec: LayerStyleSpec;
  /** Tile URL template in MapLibre form, {z}/{x}/{y} placeholders, credentials already added. */
  tilesUrl: string;
  /**
   * The source of a remote layer (src/styles/remote.ts), used instead of a
   * vector source on `tilesUrl` (D-095).
   */
  source?: SourceSpecification | undefined;
  /** false: every style layer gets `layout.visibility: "none"` (D-068). Default true. */
  visible?: boolean | undefined;
  /** 0 to 1, multiplied into the opacity properties (src/styles/opacity.ts). Default 1. */
  opacity?: number | undefined;
  /** The map's display filter (D-175), joined to each style layer's own. */
  filter?: MapFilterExpression | undefined;
  /** Under the basemap's names or buildings (D-205); absent or null: above all of it. */
  below?: Below | null | undefined;
}

/** A saved initial view (D-068). */
export interface StyleView {
  center: [number, number];
  zoom: number;
  bearing: number;
  pitch: number;
}

export type BaseStyle =
  /** A remote vector style: used as the base document (its sprite, glyphs, sources). */
  | { kind: "vector"; basemap: Basemap; style: StyleSpecification; styleUrl: string }
  | { kind: "raster"; basemap: Basemap }
  /** No basemap, or it could not be fetched. */
  | { kind: "none"; reason?: "not_requested" | "unavailable" };

/** A MapLibre multi-sprite entry. */
export interface SpriteEntry {
  id: string;
  url: string;
}

/** kartaCMS's own sprites and glyphs, added to every assembled style (D-063, D-064). */
export interface StyleAssets {
  /** One entry per built sprite set: `karta-<slug>`. */
  sprites: SpriteEntry[];
  /** kartaCMS's glyph URL template, used when the base has no glyphs. */
  glyphs: string;
  /** Font-stack names kartaCMS serves: the bundled fonts and the ready uploaded ones. */
  fonts: readonly string[];
}

export interface AssembleInput {
  name: string;
  base: BaseStyle;
  /** Drawn in this order, above the basemap unless `below` says otherwise. */
  layers: StyledLayer[];
  /** What the map changes in its basemap, and its scene (D-205). */
  basemapLook?: BasemapLook | undefined;
  scene?: MapScene | undefined;
  /** The ground's heights, from an elevation layer. */
  terrain?: { source: RasterDEMSourceSpecification; exaggeration: number } | undefined;
  /** Sprites, glyphs and fonts; omitted, the style gets none of kartaCMS's own. */
  assets?: StyleAssets | undefined;
  /**
   * A saved view sets center, zoom, bearing and pitch. Absent or null: the view
   * fits the extent of the visible layers (of all of them if none is visible).
   */
  view?: StyleView | null | undefined;
  /** More `karta:*` metadata, added after the basemap, status and fonts. */
  metadata?: Record<string, unknown> | undefined;
}

/** Remote basemap styles, cached in memory. */
export interface BasemapStyleCache {
  /** The parsed, checked style, or undefined if it cannot be had right now. Never throws. */
  get(url: string): Promise<{ style: StyleSpecification; styleUrl: string } | undefined>;
}
