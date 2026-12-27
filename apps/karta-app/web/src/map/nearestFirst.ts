/** Among the points whose heat reaches a place, the one that is meant (D-234). */
import type { MapGeoJSONFeature, Map as MapLibreMap, Point } from "maplibre-gl";

/**
 * What `queryRenderedFeatures` found at a point, with the points of a heat map in
 * order of their distance to it: MapLibre gives all that are within their radius,
 * in no order that means anything. The rest keep their places.
 */
export function nearestFirst(
  map: Pick<MapLibreMap, "project">,
  point: Pick<Point, "x" | "y">,
  found: MapGeoJSONFeature[],
): MapGeoJSONFeature[] {
  const isHeat = (feature: MapGeoJSONFeature) => feature.layer?.type === "heatmap";
  const away = ({ geometry }: MapGeoJSONFeature) => {
    const places =
      geometry.type === "Point"
        ? [geometry.coordinates]
        : geometry.type === "MultiPoint"
          ? geometry.coordinates
          : [];
    return Math.min(
      ...places.map((place) => {
        const at = map.project(place as [number, number]);
        return Math.hypot(at.x - point.x, at.y - point.y);
      }),
    );
  };
  const near = found
    .filter(isHeat)
    .map((feature) => ({ feature, away: away(feature) }))
    .sort((a, b) => a.away - b.away);
  if (near.length < 2) return found;
  let next = 0;
  return found.map((feature) => (isHeat(feature) ? (near[next++]?.feature ?? feature) : feature));
}
