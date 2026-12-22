/**
 * Measuring in the viewer (D-136), in the browser: great-circle distances and
 * spherical areas on the WGS84 mean radius, and their display. Pure, so it is
 * tested without MapLibre.
 */

/** [longitude, latitude] in degrees. */
export type LngLat = [number, number];

export type MeasureMode = "distance" | "area";

/** The WGS84 mean radius, in metres. */
const R = 6_371_008.8;
const rad = (deg: number) => (deg * Math.PI) / 180;

/** The great-circle distance between two points, in metres (haversine). */
export function distance(a: LngLat, b: LngLat): number {
  const dLat = rad(b[1] - a[1]);
  const dLng = rad(b[0] - a[0]);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** The length of a line through the points, in metres. */
export function lineLength(points: readonly LngLat[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += distance(points[i - 1] as LngLat, points[i] as LngLat);
  }
  return total;
}

/**
 * The area of the polygon the points make (closed for it), in square metres,
 * on the sphere; 0 for fewer than three points.
 */
export function ringArea(points: readonly LngLat[]): number {
  if (points.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const [lng1, lat1] = points[i] as LngLat;
    const [lng2, lat2] = points[(i + 1) % points.length] as LngLat;
    sum += rad(lng2 - lng1) * (2 + Math.sin(rad(lat1)) + Math.sin(rad(lat2)));
  }
  return Math.abs((sum * R * R) / 2);
}

const number = (value: number, digits: number) =>
  new Intl.NumberFormat("en", {
    maximumFractionDigits: digits,
    minimumFractionDigits: digits,
  }).format(value);

/** "850 m", "12.5 m", "1.24 km", "152.3 km". */
export function formatDistance(metres: number): string {
  if (metres < 1000) return `${number(metres, metres < 10 ? 1 : 0)} m`;
  const km = metres / 1000;
  return `${number(km, km < 100 ? 2 : 1)} km`;
}

/** "450 m²", "2.35 ha", "12.40 km²". */
export function formatArea(squareMetres: number): string {
  if (squareMetres < 10_000) return `${number(squareMetres, 0)} m²`;
  if (squareMetres < 1_000_000) return `${number(squareMetres / 10_000, 2)} ha`;
  return `${number(squareMetres / 1_000_000, 2)} km²`;
}

/** The readout for the points so far; null before there is anything to measure. */
export function measureText(mode: MeasureMode, points: readonly LngLat[]): string | null {
  if (mode === "distance") {
    return points.length < 2 ? null : formatDistance(lineLength(points));
  }
  if (points.length < 3) return null;
  return `${formatArea(ringArea(points))} · perimeter ${formatDistance(
    lineLength([...points, points[0] as LngLat]),
  )}`;
}

/** The GeoJSON drawn for a measurement: the points, and the line or polygon through them. */
export function measureGeoJson(
  mode: MeasureMode,
  points: readonly LngLat[],
): GeoJSON.FeatureCollection {
  const features: GeoJSON.Feature[] = points.map((p) => ({
    type: "Feature",
    properties: {},
    geometry: { type: "Point", coordinates: [...p] },
  }));
  if (mode === "area" && points.length >= 3) {
    features.unshift({
      type: "Feature",
      properties: {},
      geometry: {
        type: "Polygon",
        coordinates: [[...points, points[0] as LngLat].map((p) => [...p])],
      },
    });
  } else if (points.length >= 2) {
    const line = mode === "area" ? [...points, points[0] as LngLat] : points;
    features.unshift({
      type: "Feature",
      properties: {},
      geometry: { type: "LineString", coordinates: line.map((p) => [...p]) },
    });
  }
  return { type: "FeatureCollection", features };
}
