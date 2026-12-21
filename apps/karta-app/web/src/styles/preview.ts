/**
 * The live preview of unsaved style edits (contract "Live preview"): in the
 * assembled style already loaded in the map, the layer's own style layers
 * (ids `karta:<slug>:…`) are replaced by the edited ones, at the same position.
 * The server is not involved.
 */
import type { StyleLayer } from "../api/types.ts";

/** The part of a MapLibre map the preview needs (a subset of maplibre-gl's Map). */
export interface PreviewTarget {
  getStyle(): { layers?: { id: string }[] } | undefined;
  removeLayer(id: string): unknown;
  addLayer(layer: never, beforeId?: string): unknown;
}

/** Style layer types that read no `source-layer`: rasters, data rasters (D-104) and backgrounds. */
const WITHOUT_SOURCE_LAYER = new Set(["raster", "color-relief", "hillshade", "background"]);

/**
 * The `source-layer` a style layer reads, as the server assembles it: none for
 * a raster or data raster layer, its own for a remote vector layer, else the layer's slug.
 */
export function sourceLayerOf(layer: StyleLayer, slug: string): string | undefined {
  if (WITHOUT_SOURCE_LAYER.has(layer.type)) return undefined;
  const own = layer["source-layer"];
  return typeof own === "string" && own !== "" ? own : slug;
}

/** Edited layers as they go into the assembled style: namespaced, with the layer's source. */
export function previewLayers(slug: string, layers: StyleLayer[]): StyleLayer[] {
  return layers.map((layer) => {
    const { "source-layer": _own, ...rest } = layer;
    const sourceLayer = sourceLayerOf(layer, slug);
    return {
      ...rest,
      id: `karta:${slug}:${layer.id}`,
      source: `karta:${slug}`,
      ...(sourceLayer !== undefined ? { "source-layer": sourceLayer } : {}),
    } as StyleLayer;
  });
}

/**
 * What to change: the ids to remove, and the id of the layer to insert before
 * (the first layer after the last removed one; undefined to append on top).
 */
export function previewPlan(
  currentIds: string[],
  slug: string,
): { remove: string[]; beforeId: string | undefined } {
  const prefix = `karta:${slug}:`;
  const remove = currentIds.filter((id) => id.startsWith(prefix));
  if (remove.length === 0) return { remove, beforeId: undefined };
  const lastIndex = currentIds.lastIndexOf(remove[remove.length - 1] as string);
  const beforeId = currentIds.slice(lastIndex + 1).find((id) => !id.startsWith(prefix));
  return { remove, beforeId };
}

/**
 * Replaces the layer's style layers in the map. MapLibre reports an invalid
 * layer through its error event; a throw is caught so one bad layer does not
 * stop the others. Returns the number of layers that could not be added.
 */
export function applyPreview(map: PreviewTarget, slug: string, layers: StyleLayer[]): number {
  const ids = (map.getStyle()?.layers ?? []).map((layer) => layer.id);
  const { remove, beforeId } = previewPlan(ids, slug);
  for (const id of remove) map.removeLayer(id);
  let failed = 0;
  for (const layer of previewLayers(slug, layers)) {
    try {
      map.addLayer(layer as never, beforeId);
    } catch {
      failed += 1;
    }
  }
  return failed;
}
