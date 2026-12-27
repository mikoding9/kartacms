/**
 * The selected feature of a layer drawn raised (D-234): the outline of highlight.ts
 * lies on the ground, so the shape itself is drawn once more in the highlight's
 * colour, from the layer's own tiles and as high as each of its raised layers says.
 */
import type { LayerSpecification } from "maplibre-gl";
import { MAP_HIGHLIGHT } from "../brand/colors.ts";

/** A feature as the tiles know it: by its id, or by the property that holds it. */
export interface TileFeature {
  id: string | number;
  field: string | null;
}

interface RaisedTarget {
  getStyle(): { layers?: LayerSpecification[] } | undefined;
  addLayer(layer: LayerSpecification): unknown;
  removeLayer(id: string): unknown;
}

const PREFIX = "karta-highlight-raised-";

/** Lights the feature in each raised layer of the source; null clears it. */
export function applyRaisedHighlight(
  map: RaisedTarget,
  source: string,
  feature: TileFeature | null | undefined,
) {
  const all = map.getStyle()?.layers ?? [];
  const lit = ({ id }: LayerSpecification) => id.startsWith(PREFIX);
  for (const { id } of all.filter(lit)) map.removeLayer(id);
  if (!feature) return;
  const is = (value: unknown) => ["==", ["to-string", value], String(feature.id)];
  const own = feature.field ? ["any", is(["id"]), is(["get", feature.field])] : is(["id"]);
  for (const layer of all.filter((one) => !lit(one))) {
    if (layer.type !== "fill-extrusion" || layer.source !== source) continue;
    map.addLayer({
      ...layer,
      id: `${PREFIX}${layer.id}`,
      filter: (layer.filter ? ["all", layer.filter, own] : own) as never,
      paint: {
        ...layer.paint,
        "fill-extrusion-color": MAP_HIGHLIGHT,
        "fill-extrusion-opacity": 0.6,
      },
    });
  }
}
