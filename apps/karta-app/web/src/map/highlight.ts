/**
 * The selected row's outline on a layer preview (D-090, D-129). The item list gives
 * a bounding box; the single item gives the real geometry. The box (or a ring for
 * a point) shows while the geometry loads, then the geometry replaces it.
 */
import type { GeoJSONSourceSpecification, LngLatBoundsLike, Map as MapLibreMap } from "maplibre-gl";
import type { Geometry } from "../api/types.ts";
import { SIGNAL_ORANGE } from "../brand/colors.ts";

export type BBox = [number, number, number, number];

/** What to outline: the row's box, and its geometry once loaded (drawn instead of the box). */
export interface HighlightTarget {
  bbox: BBox | null;
  geometry: Geometry | null;
}

interface Feature {
  type: "Feature";
  properties: Record<string, never>;
  geometry: Geometry;
}
interface FeatureCollection {
  type: "FeatureCollection";
  features: Feature[];
}

export const HIGHLIGHT_SOURCE = "karta-highlight";
const FILL_LAYER = "karta-highlight-fill";
const LINE_LAYER = "karta-highlight-line";
const POINT_LAYER = "karta-highlight-point";
const COLOR = SIGNAL_ORANGE;

const POLYGONS = ["Polygon", "MultiPolygon"];
const LINES = ["LineString", "MultiLineString", "Polygon", "MultiPolygon"];
const POINTS = ["Point", "MultiPoint"];

/** A point when the box has no size, else the box as a polygon. */
export function highlightFeature([west, south, east, north]: BBox): Feature {
  if (west === east && south === north) {
    return {
      type: "Feature",
      properties: {},
      geometry: { type: "Point", coordinates: [west, south] },
    };
  }
  return {
    type: "Feature",
    properties: {},
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [west, south],
          [east, south],
          [east, north],
          [west, north],
          [west, south],
        ],
      ],
    },
  };
}

/** A bare box is read as a target with no geometry. */
export function toTarget(value: BBox | HighlightTarget | null | undefined): HighlightTarget | null {
  if (!value) return null;
  if (Array.isArray(value)) return { bbox: value, geometry: null };
  return value.bbox || value.geometry ? value : null;
}

/** The geometry when there is one, else the box's outline. */
export function highlightCollection(target: HighlightTarget | null): FeatureCollection {
  if (target?.geometry) {
    return {
      type: "FeatureCollection",
      features: [{ type: "Feature", properties: {}, geometry: target.geometry }],
    };
  }
  return {
    type: "FeatureCollection",
    features: target?.bbox ? [highlightFeature(target.bbox)] : [],
  };
}

const typeIn = (types: string[]) => ["in", ["geometry-type"], ["literal", types]] as const;

/** Draws (or clears, with null) the outline. Call again after every style load. */
export function applyHighlight(map: MapLibreMap, value: BBox | HighlightTarget | null | undefined) {
  const target = toTarget(value);
  const data = highlightCollection(target);
  const source = map.getSource(HIGHLIGHT_SOURCE) as
    | { setData?: (data: FeatureCollection) => unknown }
    | undefined;
  if (source?.setData) {
    source.setData(data);
    return;
  }
  if (!target) return;
  const spec = { type: "geojson", data } as GeoJSONSourceSpecification;
  map.addSource(HIGHLIGHT_SOURCE, spec);
  map.addLayer({
    id: FILL_LAYER,
    type: "fill",
    source: HIGHLIGHT_SOURCE,
    filter: typeIn(POLYGONS) as never,
    paint: { "fill-color": COLOR, "fill-opacity": 0.12 },
  });
  map.addLayer({
    id: LINE_LAYER,
    type: "line",
    source: HIGHLIGHT_SOURCE,
    filter: typeIn(LINES) as never,
    paint: { "line-color": COLOR, "line-width": 2.5 },
  });
  map.addLayer({
    id: POINT_LAYER,
    type: "circle",
    source: HIGHLIGHT_SOURCE,
    filter: typeIn(POINTS) as never,
    paint: {
      "circle-radius": 9,
      "circle-color": "rgba(0,0,0,0)",
      "circle-stroke-color": COLOR,
      "circle-stroke-width": 2.5,
    },
  });
}

/** Moves the camera to the box; a point gets a fixed close zoom. */
export function fitToBox(map: MapLibreMap, [west, south, east, north]: BBox) {
  map.fitBounds([west, south, east, north] as LngLatBoundsLike, {
    padding: 60,
    maxZoom: 17,
    duration: 500,
  });
}
