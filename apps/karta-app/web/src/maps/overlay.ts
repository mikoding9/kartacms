/**
 * The map editor's live preview (contract "Admin panel › Map editor"): the map
 * shows the assembled style of the saved map, and every change to the draft
 * rebuilds the kartaCMS part of it (sources `karta:<slug>`, style layers
 * `karta:<slug>:<id>`) in the browser. The basemap's layers stay as they are.
 *
 * - `buildOverlay` is pure: from the draft's layers (bottom first), each with
 *   its styles from GET /api/layers/:id/styles, and the known sources, it makes
 *   the sources and style layers, in order, with visibility and opacity applied
 *   as the server does (D-068).
 * - `applyOverlay` swaps them into a MapLibre map. Sources whose definition is
 *   unchanged stay, so their tiles are not fetched again on every edit.
 */
import { joinFilters, type MapFilterExpression } from "@karta/job-types/map-filter";
import { type BasemapLayer, type Below, placeBelow } from "@karta/job-types/map-scene";
import type { Style, StyleLayer, StyleSpec } from "../api/types.ts";
import { sourceLayerOf } from "../styles/preview.ts";
import { canonicalJson } from "../styles/spec.ts";
import { applyOpacity } from "./opacity.ts";

export const KARTA_PREFIX = "karta:";

export const sourceIdOf = (slug: string) => `${KARTA_PREFIX}${slug}`;

/** A source as it appears in a style document (vector or raster, D-095). */
export type SourceSpec = Record<string, unknown> & { type: string };

export interface OverlayLayerInput {
  slug: string;
  /** null: the layer's default style. */
  styleId: string | null;
  /** The map's own style of it (D-205), instead of any other. */
  style?: StyleSpec | null | undefined;
  /** Under the basemap's names or buildings (D-205). */
  below?: Below | null | undefined;
  visible: boolean;
  opacity: number;
  /** The layer's styles; null while not known. */
  styles: Style[] | null;
  /** The map's filter as an expression, joined to each style layer's own (D-175); null for none. */
  filter: MapFilterExpression | null;
  /**
   * Style layers to use when the layer has no usable style (none at all, or
   * the list failed): the server's own choice, from /pub/layers/:slug/style.json.
   */
  fallback?: StyleLayer[] | undefined;
}

export interface Overlay {
  sources: Record<string, SourceSpec>;
  layers: StyleLayer[];
  /** The place of the style layers that aren't above the whole basemap, by id. */
  below: Record<string, Below>;
  /** Slugs drawn without a source or style (not drawn). */
  missing: string[];
}

/** The style a map layer is drawn with: the chosen one, else the default, else the first. */
export function chooseStyle(styles: readonly Style[], styleId: string | null): Style | undefined {
  return (
    (styleId ? styles.find((style) => style.id === styleId) : undefined) ??
    styles.find((style) => style.isDefault) ??
    styles[0]
  );
}

/** The style layers of a map layer: of the style it is drawn with, else the fallback. */
export function chooseStyleLayers(input: OverlayLayerInput): StyleLayer[] | null {
  const spec = input.style ?? chooseStyle(input.styles ?? [], input.styleId)?.spec;
  return spec?.layers ?? input.fallback ?? null;
}

/** Style layers namespaced into the map: `karta:<slug>:<id>`, reading the layer's source. */
export function namespaceLayers(slug: string, layers: StyleLayer[]): StyleLayer[] {
  const source = sourceIdOf(slug);
  return layers.map((layer) => {
    const { source: _source, "source-layer": _sourceLayer, ...rest } = layer;
    const id = `${source}:${layer.id}`;
    // A background layer has no source; everything else reads the layer's tiles.
    if (layer.type === "background") return { ...rest, id } as StyleLayer;
    // Rasters have no source-layer; remote vector layers keep their own (D-095).
    const sourceLayer = sourceLayerOf(layer, slug);
    return (
      sourceLayer === undefined
        ? { ...rest, id, source }
        : { ...rest, id, source, "source-layer": sourceLayer }
    ) as StyleLayer;
  });
}

/** Hidden map layers keep their style layers, with `layout.visibility: "none"` (D-068). */
function hide(layer: StyleLayer): StyleLayer {
  const layout =
    typeof layer.layout === "object" && layer.layout !== null
      ? (layer.layout as Record<string, unknown>)
      : {};
  return { ...layer, layout: { ...layout, visibility: "none" } };
}

export function buildOverlay(
  layers: OverlayLayerInput[],
  knownSources: Record<string, SourceSpec>,
): Overlay {
  const overlay: Overlay = { sources: {}, layers: [], below: {}, missing: [] };
  for (const input of layers) {
    const sourceId = sourceIdOf(input.slug);
    const source = knownSources[sourceId];
    const styleLayers = chooseStyleLayers(input);
    if (!source || !styleLayers) {
      overlay.missing.push(input.slug);
      continue;
    }
    overlay.sources[sourceId] = source;
    for (const layer of namespaceLayers(input.slug, styleLayers)) {
      const filtered =
        input.filter && layer.type !== "background"
          ? ({ ...layer, filter: joinFilters(layer.filter, input.filter) } as StyleLayer)
          : layer;
      const withOpacity = applyOpacity(filtered, input.opacity);
      overlay.layers.push(input.visible ? withOpacity : hide(withOpacity));
      if (input.below) overlay.below[layer.id] = input.below;
    }
  }
  return overlay;
}

/** The part of a MapLibre map the overlay needs (a subset of maplibre-gl's Map). */
export interface OverlayTarget {
  getStyle(): { layers?: BasemapLayer[]; sources?: Record<string, unknown> } | undefined;
  removeLayer(id: string): unknown;
  addLayer(layer: never, beforeId?: string): unknown;
  removeSource(id: string): unknown;
  addSource(id: string, source: never): unknown;
}

const sameJson = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

/**
 * Replaces the kartaCMS sources and layers in the map with the overlay's, on
 * top of the basemap or below its names or buildings, as the server does. A layer or source MapLibre refuses is skipped so the
 * others still draw. Returns the number refused.
 */
export function applyOverlay(map: OverlayTarget, overlay: Overlay): number {
  const style = map.getStyle();
  for (const layer of style?.layers ?? []) {
    if (layer.id.startsWith(KARTA_PREFIX)) map.removeLayer(layer.id);
  }
  const kept = new Set<string>();
  for (const [id, source] of Object.entries(style?.sources ?? {})) {
    if (!id.startsWith(KARTA_PREFIX)) continue;
    const next = overlay.sources[id];
    if (next && sameJson(source, next)) kept.add(id);
    else map.removeSource(id);
  }
  let failed = 0;
  for (const [id, source] of Object.entries(overlay.sources)) {
    if (kept.has(id)) continue;
    try {
      map.addSource(id, source as never);
    } catch {
      failed += 1;
    }
  }
  const base = (style?.layers ?? []).filter((layer) => !layer.id.startsWith(KARTA_PREFIX));
  for (const layer of overlay.layers) {
    const below = overlay.below[layer.id];
    const before = below && base[placeBelow(base, below)]?.id;
    try {
      if (before) map.addLayer(layer as never, before);
      else map.addLayer(layer as never);
    } catch {
      failed += 1;
    }
  }
  return failed;
}
