/**
 * Tiles carry their shapes a little beyond their own edge. Pieces of one shape from two
 * tiles so lie over each other there, and a see-through colour shows it as a stripe.
 */
import type { MapGeoJSONFeature } from "maplibre-gl";

type Geometry = MapGeoJSONFeature["geometry"];
type Position = number[];
/** Which side of the tile: 0 for west and east, 1 for north and south. */
type Axis = 0 | 1;

/** From latitude to Web Mercator, where the edges between two points are straight, and back. */
const mercator = (lat: number) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
const latitude = (y: number) => (Math.atan(Math.sinh(y)) * 180) / Math.PI;

/** The part of a ring on one side of a line along a tile's edge; `keep` is 1 for above it. */
function cut(ring: Position[], axis: Axis, at: number, keep: 1 | -1): Position[] {
  const inside = (p: Position) => ((p[axis] as number) - at) * keep >= 0;
  const kept: Position[] = [];
  let from = ring.at(-1);
  for (const to of ring) {
    if (from && inside(from) !== inside(to)) {
      const share = (at - (from[axis] as number)) / ((to[axis] as number) - (from[axis] as number));
      const other = axis === 0 ? 1 : 0;
      const a = from[other] as number;
      const across = a + ((to[other] as number) - a) * share;
      kept.push(axis === 0 ? [at, across] : [across, at]);
    }
    if (inside(to)) kept.push(to);
    from = to;
  }
  return kept;
}

/** An area without what lies outside its tile; null when nothing is left. Others stay as they are. */
export function clipToTile(geometry: Geometry, z: number, x: number, y: number): Geometry | null {
  if (geometry.type !== "Polygon" && geometry.type !== "MultiPolygon") return geometry;
  const tiles = 2 ** z;
  const west = (x / tiles) * 360 - 180;
  const east = ((x + 1) / tiles) * 360 - 180;
  const north = Math.PI * (1 - (2 * y) / tiles);
  const south = Math.PI * (1 - (2 * (y + 1)) / tiles);
  const clip = (ring: Position[]): Position[] => {
    // Open, as its last point is its first.
    let open = ring.slice(0, -1).map((p) => [p[0] as number, mercator(p[1] as number)]);
    open = cut(open, 0, west, 1);
    open = cut(open, 0, east, -1);
    open = cut(open, 1, south, 1);
    open = cut(open, 1, north, -1);
    const closed = open.length < 3 ? [] : [...open, open[0] as Position];
    return closed.map((p) => [p[0] as number, latitude(p[1] as number)]);
  };
  const polygons = (geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates)
    .map((rings) => rings.map(clip))
    // Without its outer ring, nothing is left of a polygon; a hole may go alone.
    .filter((rings) => (rings[0]?.length ?? 0) > 0)
    .map((rings) => rings.filter((ring) => ring.length > 0));
  if (polygons.length === 0) return null;
  return { type: "MultiPolygon", coordinates: polygons };
}
