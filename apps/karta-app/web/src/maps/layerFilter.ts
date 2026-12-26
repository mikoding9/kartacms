/**
 * A map layer's filter in the editor (D-175): which layers take one, what is wrong
 * with one, and how the canvas draws one that isn't saved yet. The translation for
 * the map is the server's own, from the shared package.
 */
import {
  HIDE_ALL,
  type MapFilterExpression,
  mapFilterExpression,
} from "@karta/job-types/map-filter";
import type { RowRule } from "@karta/job-types/row-rule";
import type { Layer, LayerAttribute } from "../api/types.ts";
import { ruleAttributes } from "../layers/filters.ts";
import type { LayerInfo } from "./MapLayersPanel.tsx";

/** What the editor knows of a layer; without attributes for one missing from GET /api/layers. */
type Known = Pick<
  LayerInfo,
  | "kind"
  | "attributes"
  | "geometryColumn"
  | "sourceType"
  | "primaryKey"
  | "featureIdColumn"
  | "effectiveFeatureId"
>;
type Needed = Pick<Layer, "attributes" | "sourceType" | "primaryKey">;

/** A layer with what a filter needs, all of it only from GET /api/layers. */
export type FilterableLayer = LayerInfo & Needed;

const isKnown = <L extends Known>(layer: L | undefined): layer is L & Needed =>
  layer?.attributes !== undefined &&
  layer.sourceType !== undefined &&
  layer.primaryKey !== undefined;

/**
 * The table's primary key, which is the tiles' feature id. Only a layer's managers are told it
 * (D-220); for others it is the feature id, unless the layer has a column of its own for that.
 */
export const tileKey = (
  layer: Pick<LayerInfo, "primaryKey" | "featureIdColumn" | "effectiveFeatureId">,
): string | null =>
  layer.primaryKey ?? (layer.featureIdColumn ? null : (layer.effectiveFeatureId ?? null));

/** Not a raster, a remote layer, or one whose attributes aren't known. */
export const canFilter = (layer: LayerInfo | undefined): layer is FilterableLayer =>
  isKnown(layer) &&
  layer.kind === "vector" &&
  layer.sourceType !== "remote" &&
  filterAttributes(layer).length > 0;

/** The attributes without the geometry. */
export const filterAttributes = (layer: Known): LayerAttribute[] =>
  (layer.attributes ?? []).filter((attribute) => attribute.name !== layer.geometryColumn);

/** Why the map can't use the filter; null when it can, or the layer isn't known enough to say. */
export function filterProblem(rule: RowRule, layer: Known): string | null {
  if (!isKnown(layer)) return null;
  const names = new Set(filterAttributes(layer).map((attribute) => attribute.name));
  const gone = ruleAttributes(rule).filter((name) => !names.has(name));
  if (gone.length > 0) {
    const quoted = gone.map((name) => `“${name}”`).join(", ");
    return `The layer no longer has ${quoted}, so the map shows none of its features. Change or remove the filter.`;
  }
  const result = mapFilterExpression(rule, { ...layer, primaryKey: tileKey(layer) });
  return result.ok ? null : result.reason;
}

/** The filter as the server will put it into the map's style. */
export function drawnFilter(rule: RowRule, layer: Known): MapFilterExpression {
  const result = isKnown(layer)
    ? mapFilterExpression(rule, { ...layer, primaryKey: tileKey(layer) })
    : null;
  return result?.ok ? result.expression : HIDE_ALL;
}
