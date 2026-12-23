/**
 * The size of a feature for the Data tab's feature panel (D-153): the area of a
 * polygon or the length of a line, on a sphere of the WGS84 mean radius. Close
 * enough to describe a feature; not a survey measurement.
 */
import type { Geometry } from "../api/types.ts";

const RADIUS = 6371008.8;
const rad = (degrees: number) => (degrees * Math.PI) / 180;

type Position = number[];

/** Great-circle length of a line in metres (haversine). */
export function lineLength(line: Position[]): number {
  let total = 0;
  for (let i = 1; i < line.length; i++) {
    const [lon1 = 0, lat1 = 0] = line[i - 1] ?? [];
    const [lon2 = 0, lat2 = 0] = line[i] ?? [];
    const dLat = rad(lat2 - lat1);
    const dLon = rad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
    total += 2 * RADIUS * Math.asin(Math.min(1, Math.sqrt(a)));
  }
  return total;
}

/** Area of a ring in square metres, unsigned (spherical excess, as in geojson-area). */
export function ringArea(ring: Position[]): number {
  let total = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    const [lon1 = 0, lat1 = 0] = ring[i] ?? [];
    const [lon2 = 0, lat2 = 0] = ring[i + 1] ?? [];
    total += rad(lon2 - lon1) * (2 + Math.sin(rad(lat1)) + Math.sin(rad(lat2)));
  }
  return Math.abs((total * RADIUS * RADIUS) / 2);
}

const polygonArea = (rings: Position[][]) =>
  rings.reduce((sum, ring, index) => sum + (index === 0 ? ringArea(ring) : -ringArea(ring)), 0);

export type Measure = { kind: "area" | "length"; value: number } | null;

export function measure(geometry: Geometry | null): Measure {
  switch (geometry?.type) {
    case "Polygon":
      return { kind: "area", value: polygonArea(geometry.coordinates) };
    case "MultiPolygon":
      return {
        kind: "area",
        value: geometry.coordinates.reduce((sum, polygon) => sum + polygonArea(polygon), 0),
      };
    case "LineString":
      return { kind: "length", value: lineLength(geometry.coordinates) };
    case "MultiLineString":
      return {
        kind: "length",
        value: geometry.coordinates.reduce((sum, line) => sum + lineLength(line), 0),
      };
    default:
      return null;
  }
}

const NUMBER = new Intl.NumberFormat("en", { maximumFractionDigits: 1 });
const PRECISE = new Intl.NumberFormat("en", { maximumFractionDigits: 2 });

/** "1,234.5 m²", "3.21 km²", "850 m", "12.4 km". */
export function formatMeasure(value: Measure): string | null {
  if (!value) return null;
  if (value.kind === "area") {
    return value.value >= 1e6
      ? `${PRECISE.format(value.value / 1e6)} km²`
      : `${NUMBER.format(value.value)} m²`;
  }
  return value.value >= 1000
    ? `${PRECISE.format(value.value / 1000)} km`
    : `${NUMBER.format(value.value)} m`;
}
