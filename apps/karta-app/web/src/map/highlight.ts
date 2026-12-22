/**
 * The selected row's outline on a layer preview (D-090). The item API returns a
 * bounding box, not the geometry, so the outline is the box, or a ring for a point.
 */
import type { GeoJSONSourceSpecification, LngLatBoundsLike, Map as MapLibreMap } from "maplibre-gl";
import { SIGNAL_ORANGE } from "../brand/colors.ts";

export type BBox = [number, number, number, number];

type Geometry =
  | { type: "Point"; coordinates: [number, number] }
  | { type: "Polygon"; coordinates: [number, number][][] };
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
const LINE_LAYER = "karta-highlight-line";
const POINT_LAYER = "karta-highlight-point";
const COLOR = SIGNAL_ORANGE;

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

const collection = (bbox: BBox | null): FeatureCollection => ({
  type: "FeatureCollection",
  features: bbox ? [highlightFeature(bbox)] : [],
});

/** Draws (or clears, with null) the outline. Call again after every style load. */
export function applyHighlight(map: MapLibreMap, bbox: BBox | null) {
  const source = map.getSource(HIGHLIGHT_SOURCE) as
    | { setData?: (data: FeatureCollection) => unknown }
    | undefined;
  if (source?.setData) {
    source.setData(collection(bbox));
    return;
  }
  if (!bbox) return;
  const spec: GeoJSONSourceSpecification = { type: "geojson", data: collection(bbox) };
  map.addSource(HIGHLIGHT_SOURCE, spec);
  map.addLayer({
    id: LINE_LAYER,
    type: "line",
    source: HIGHLIGHT_SOURCE,
    filter: ["==", ["geometry-type"], "Polygon"],
    paint: { "line-color": COLOR, "line-width": 2.5 },
  });
  map.addLayer({
    id: POINT_LAYER,
    type: "circle",
    source: HIGHLIGHT_SOURCE,
    filter: ["==", ["geometry-type"], "Point"],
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
