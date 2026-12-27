/** What is drawn at a point, topmost first, also on the globe. */
import type { MapGeoJSONFeature, Map as MapLibreMap, Point } from "maplibre-gl";

/** Half of the box to look in where a layer's sizes are not plain to see, in pixels. */
const REACH = 60;
/** In degrees: there and back on the near side differs by a tenth of a millionth at most. */
const SAME_PLACE = 1e-4;

type Spot = { x: number; y: number };

/**
 * `queryRenderedFeatures`, and on the globe the circles exactly where they are drawn.
 * MapLibre (6.23) looks for circles as far around the point as a circle is wide on a
 * flat map. Towards the globe's edge that distance shrinks on the screen, so a circle
 * there answers in its middle only; beside the edge it grows, so empty space answers
 * for a circle far away. So the circles come from a box as wide as the largest of them,
 * and each one's own size and side of the globe say if it is hit.
 *
 * Without heat maps: MapLibre answers with every point whose heat reaches here, and
 * none of them is what the person points at (D-234).
 */
export function featuresAt(map: MapLibreMap, point: Point): MapGeoJSONFeature[] {
  // At a function by zoom, too: above that zoom the check only costs a little.
  const projection = map.getProjection()?.type;
  const drawn = map.getLayersOrder();
  const order = drawn.filter((id) => map.getLayer(id)?.type !== "heatmap");
  const but = order.length < drawn.length ? { layers: order } : undefined;
  if (projection === undefined || projection === "mercator")
    return map.queryRenderedFeatures(point, but);
  const zoom = map.getZoom();
  // The layers by the half of their box: a small circle is not looked for as far as a large one.
  const boxes = new Map<number, string[]>();
  /** What MapLibre's own answer at the point is kept for: all but circles of a known size. */
  const others: string[] = [];
  for (const id of order) {
    const layer = map.getLayer(id);
    if (layer?.type !== "circle") {
      others.push(id);
      continue;
    }
    // As MapLibre does: no lower end means none, and near a pole the globe's zoom is below 0.
    if ((layer.minzoom && zoom < layer.minzoom) || (layer.maxzoom && zoom >= layer.maxzoom))
      continue;
    if (map.getLayoutProperty(id, "visibility") === "none") continue;
    const radius = atMost(map.getPaintProperty(id, "circle-radius"), 5, zoom);
    const stroke = atMost(map.getPaintProperty(id, "circle-stroke-width"), 0, zoom);
    const known = radius !== null && stroke !== null;
    if (!known) others.push(id);
    // One more pixel: a middle on the box's side is as likely left out as kept.
    const half = known ? Math.ceil(radius + stroke) + 1 : REACH;
    const same = boxes.get(half);
    if (same) same.push(id);
    else boxes.set(half, [id]);
  }
  if (boxes.size === 0) return map.queryRenderedFeatures(point, but);
  const found = others.length > 0 ? map.queryRenderedFeatures(point, { layers: others }) : [];
  const circles: MapGeoJSONFeature[] = [];
  for (const [half, layers] of boxes) {
    const near = map.queryRenderedFeatures(
      [
        [point.x - half, point.y - half],
        [point.x + half, point.y + half],
      ],
      { layers },
    );
    for (const feature of near) if (spotHit(map, point, feature) !== null) circles.push(feature);
  }
  // Where the sizes could not be told, a circle larger than the box: its flat middle part.
  const beyond = found.filter((feature) => {
    if (feature.layer.type !== "circle") return false;
    const at = spotHit(map, point, feature);
    return at !== null && Math.max(Math.abs(at.x - point.x), Math.abs(at.y - point.y)) > REACH;
  });
  const rest = found.filter((feature) => feature.layer.type !== "circle");
  if (circles.length + beyond.length === 0) return rest;
  const place = new Map(order.map((id, index) => [id, index]));
  const placeOf = (feature: MapGeoJSONFeature) => place.get(feature.layer.id) ?? -1;
  return [...circles, ...beyond, ...rest].sort((a, b) => placeOf(b) - placeOf(a));
}

/**
 * The most that a paint value can be at this zoom for any feature, or null where that
 * is not plain to see: a number, or an expression that chooses among numbers.
 */
export function atMost(value: unknown, usual: number, zoom: number): number | null {
  if (value === undefined || value === null) return usual;
  if (typeof value === "number") return value;
  if (!Array.isArray(value)) return null;
  const [name, ...parts] = value as unknown[];
  const among = (outputs: unknown[]) => {
    let most: number | null = null;
    for (const output of outputs) {
      const one = atMost(output, usual, zoom);
      if (one === null) return null;
      most = Math.max(most ?? one, one);
    }
    return most;
  };
  const odd = (from: number) => parts.filter((_, index) => index >= from && index % 2 === 1);
  const even = (from: number) => parts.filter((_, index) => index >= from && index % 2 === 0);
  const byZoom = (input: unknown) => Array.isArray(input) && input[0] === "zoom";
  /** How many of the stops are at this zoom or below it. */
  const below = (stops: unknown[]) => stops.filter((stop) => (stop as number) <= zoom).length;
  switch (name) {
    case "literal":
      return typeof parts[0] === "number" ? parts[0] : null;
    case "interpolate": {
      // ["interpolate", how, input, stop, output, …]; a curve of its own can go above its stops.
      const how = Array.isArray(parts[0]) ? parts[0][0] : null;
      if (how !== "linear" && how !== "exponential") return null;
      const outputs = odd(3);
      if (!byZoom(parts[1])) return among(outputs);
      // Between two stops, no more than the larger of them.
      const passed = below(even(2));
      return among(outputs.slice(Math.max(passed - 1, 0), passed + 1));
    }
    case "step": {
      // ["step", input, output, stop, output, …]
      const outputs = odd(1);
      return among(byZoom(parts[0]) ? outputs.slice(below(even(2))).slice(0, 1) : outputs);
    }
    case "match":
      // ["match", input, label, output, …, otherwise]
      return among([...even(2), parts.at(-1)]);
    case "case":
      // ["case", test, output, …, otherwise]
      return among([...odd(1), parts.at(-1)]);
    case "coalesce":
      return among(parts);
    default:
      return null;
  }
}

/** Where a circle under the pointer has its middle on the screen; null for anything else. */
function spotHit(
  map: MapLibreMap,
  point: Point,
  { layer, geometry }: MapGeoJSONFeature,
): Spot | null {
  if (layer.type !== "circle") return null;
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
  for (const [lng, lat] of places) {
    if (lng === undefined || lat === undefined) continue;
    const at = map.project([lng, lat]);
    if (Math.hypot(at.x - point.x, at.y - point.y) > size) continue;
    if (isInFront(map, lng, lat, at)) return at;
  }
  return null;
}

/**
 * Whether a place is on the side of the globe that faces the viewer. MapLibre (6.23)
 * knows it for its markers, but not in public. A place behind the globe is drawn where
 * another place is in front, and that one is what comes back from the screen.
 */
function isInFront(map: MapLibreMap, lng: number, lat: number, at: Spot): boolean {
  const back = map.unproject([at.x, at.y]);
  const around = Math.abs(back.lng - lng) % 360;
  const east = Math.min(around, 360 - around) * Math.cos((lat * Math.PI) / 180);
  return Math.hypot(back.lat - lat, east) <= SAME_PLACE;
}
