/** What is drawn at a point, topmost first, also near the edge of the globe. */
import type { MapGeoJSONFeature, Map as MapLibreMap, Point } from "maplibre-gl";

/** Half of the box to look in, in pixels: no circle that Karta draws is larger. */
const REACH = 60;

/**
 * `queryRenderedFeatures`, and on the globe also the outer part of large circles.
 * MapLibre (6.23) first looks for candidates as far around the point as a circle is
 * wide on a flat map. Towards the globe's edge that distance shrinks on the screen, so a
 * circle there answers in its middle only. A box finds it, and its size says if it is hit.
 */
export function featuresAt(map: MapLibreMap, point: Point): MapGeoJSONFeature[] {
  const exact = map.queryRenderedFeatures(point);
  // At a function by zoom, too: above that zoom the check only costs a little.
  const projection = map.getProjection()?.type;
  if (projection === undefined || projection === "mercator") return exact;
  const box = map.queryRenderedFeatures([
    [point.x - REACH, point.y - REACH],
    [point.x + REACH, point.y + REACH],
  ]);
  const circles = box.filter((feature) => isHit(map, point, feature));
  if (circles.length === 0) return exact;
  const order = map.getLayersOrder();
  return [...circles, ...exact.filter((feature) => feature.layer.type !== "circle")].sort(
    (a, b) => order.indexOf(b.layer.id) - order.indexOf(a.layer.id),
  );
}

function isHit(map: MapLibreMap, point: Point, { layer, geometry }: MapGeoJSONFeature): boolean {
  if (layer.type !== "circle") return false;
  const places =
    geometry.type === "Point"
      ? [geometry.coordinates]
      : geometry.type === "MultiPoint"
        ? geometry.coordinates
        : [];
  // The answer's paint holds this feature's own values, not the expressions.
  const paint = (layer.paint ?? {}) as Record<string, unknown>;
  const number = (name: string, usual: number) => {
    const value = paint[name];
    return typeof value === "number" ? value : usual;
  };
  const size = number("circle-radius", 5) + number("circle-stroke-width", 0);
  return places.some(([lng, lat]) => {
    if (lng === undefined || lat === undefined) return false;
    const at = map.project([lng, lat]);
    return Math.hypot(at.x - point.x, at.y - point.y) <= size;
  });
}
