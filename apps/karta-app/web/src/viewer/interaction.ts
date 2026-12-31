/** What a click and the pointer do on a map's features (D-206), as its author set it. */
import type {
  GeoJSONSource,
  MapGeoJSONFeature,
  Map as MapLibreMap,
  Point,
  Popup,
} from "maplibre-gl";
import { fillText } from "../fields/fillText.ts";
import { popupHeading } from "../fields/popup.ts";
import { featuresAt } from "../map/featuresAt.ts";
import { clipToTile } from "./clipToTile.ts";
import { KARTA_PREFIX, layerOfStyleLayer, type ViewerLayer } from "./style.ts";

interface Piece {
  type: "Feature";
  /** Metres above the ground, of a raised shape (D-234). */
  properties: { base?: number; height?: number };
  geometry: MapGeoJSONFeature["geometry"];
}

export const HOVER_SOURCE = "viewer-hover";
/** `--color-map-highlight` of brand/theme.css: it must stand out on any map. */
const COLOR = "#ff7a1a";
export const HOVER_LAYERS = [
  {
    id: "viewer-hover-fill",
    type: "fill",
    source: HOVER_SOURCE,
    filter: ["all", ["==", ["geometry-type"], "Polygon"], ["!", ["has", "height"]]],
    // Without an outline: the features come cut at the tiles' edges.
    paint: { "fill-color": COLOR, "fill-opacity": 0.55, "fill-antialias": false },
  },
  {
    id: "viewer-hover-line",
    type: "line",
    source: HOVER_SOURCE,
    filter: ["==", ["geometry-type"], "LineString"],
    paint: {
      "line-color": COLOR,
      "line-width": 5,
      "line-opacity": 0.8,
      // It is set for each line: it must not slide there from the last one.
      "line-offset-transition": { duration: 0 },
    },
  },
  {
    id: "viewer-hover-point",
    type: "circle",
    source: HOVER_SOURCE,
    filter: ["==", ["geometry-type"], "Point"],
    paint: {
      "circle-radius": 9,
      "circle-color": COLOR,
      "circle-opacity": 0.35,
      "circle-stroke-color": COLOR,
      "circle-stroke-width": 2,
    },
  },
] as const;
/**
 * A raised shape is lit as high as it is drawn: a flat one would lie at its foot.
 * Added with the first such shape, as MapLibre draws a map with a 3D layer another way.
 */
const HOVER_RAISED = {
  id: "viewer-hover-raised",
  type: "fill-extrusion",
  source: HOVER_SOURCE,
  filter: ["has", "height"],
  paint: {
    "fill-extrusion-color": COLOR,
    "fill-extrusion-height": ["get", "height"],
    "fill-extrusion-base": ["get", "base"],
    "fill-extrusion-opacity": 0.6,
  },
} as const;

export interface Hit {
  feature: MapGeoJSONFeature;
  layer: ViewerLayer | undefined;
}

/** The topmost feature of a layer that answers; the others let it through. */
export function hitAt(
  map: MapLibreMap,
  point: Point,
  layers: readonly ViewerLayer[],
  answers: (layer: ViewerLayer | undefined) => boolean,
): Hit | null {
  return hitAmong(featuresAt(map, point), layers, answers);
}

/** The same among what was found at a point, topmost first: to ask twice and look once. */
function hitAmong(
  found: readonly MapGeoJSONFeature[],
  layers: readonly ViewerLayer[],
  answers: (layer: ViewerLayer | undefined) => boolean,
): Hit | null {
  for (const feature of found) {
    if (!feature.layer?.id?.startsWith(KARTA_PREFIX)) continue;
    const layer = layerOfStyleLayer(layers, feature.layer.id);
    if (answers(layer)) return { feature, layer };
  }
  return null;
}

export const clickable = (layer: ViewerLayer | undefined) => layer?.interaction?.click !== "none";
const hoverOf = (layer: ViewerLayer | undefined) => layer?.interaction?.hover ?? "none";
/** Between a popup and the edge of the map, in pixels. */
const GAP = 8;

/** How far a popup is over the right edge of the map, or, below 0, over the left one. */
export function beyondEdge(
  popup: Pick<DOMRect, "left" | "right">,
  map: Pick<DOMRect, "left" | "right">,
): number {
  const right = Math.max(0, popup.right - (map.right - GAP));
  // Wider than the map: its beginning shows.
  return right - Math.max(0, map.left + GAP - (popup.left - right));
}

export const hovers = (layer: ViewerLayer | undefined) => hoverOf(layer) !== "none";

export function hoverText({ feature, layer }: Hit): string {
  const own = layer?.interaction?.label;
  const fields = layer?.fields ?? [];
  if (own) return fillText(own, feature.properties, fields, false).trim();
  return popupHeading(layer?.title ?? "", layer?.popupTitle ?? null, feature.properties, fields)
    .title;
}

/** The feature's pieces, one from each tile, where the tiles say which belong together. */
function whole(map: MapLibreMap, { feature, layer }: Hit): Piece[] {
  const all =
    feature.id === undefined || !layer
      ? [feature]
      : map
          .queryRenderedFeatures({
            layers: layer.styleLayerIds.filter((id) => map.getLayer(id)),
          })
          .filter((other) => other.id === feature.id);
  // A label or an outline of a raised shape lies on the ground: the shape itself is lit.
  const raised = all.filter((piece) => piece.layer.type === "fill-extrusion");
  if (raised.length > 0)
    return raised.map((piece) => ({
      type: "Feature",
      properties: heights(piece),
      geometry: piece.geometry,
    }));
  // Once, and no more: the colour is see-through. A fill and its outline both answer with
  // the same shape, and tiles overlap at their edges.
  const pieces = new Map<string, Piece>();
  for (const piece of all) {
    const { _z: z, _x: x, _y: y } = piece;
    const geometry = z === undefined ? piece.geometry : clipToTile(piece.geometry, z, x, y);
    if (geometry)
      pieces.set(JSON.stringify(geometry), { type: "Feature", properties: {}, geometry });
  }
  return [...pieces.values()];
}

/** From where to where a raised shape goes: the answer's paint holds its own values. */
function heights({ layer }: MapGeoJSONFeature): Piece["properties"] {
  const paint = (layer.paint ?? {}) as Record<string, unknown>;
  const metres = (value: unknown) => (typeof value === "number" ? value : 0);
  return {
    base: metres(paint["fill-extrusion-base"]),
    height: metres(paint["fill-extrusion-height"]),
  };
}

/**
 * Follows the pointer, once per frame. `layers` is asked each time; `paused` while
 * something else needs the pointer. Answers how to stop.
 */
export function followPointer(
  PopupClass: typeof Popup,
  map: MapLibreMap,
  layers: () => readonly ViewerLayer[],
  paused: () => boolean,
): () => void {
  let frame = 0;
  let label: Popup | null = null;
  let lit: string | null = null;

  const light = (features: Piece[]) => {
    const source = map.getSource(HOVER_SOURCE) as GeoJSONSource | undefined;
    if (source && !map.getLayer(HOVER_RAISED.id) && features.some((f) => "height" in f.properties))
      map.addLayer(HOVER_RAISED as unknown as Parameters<MapLibreMap["addLayer"]>[0]);
    source?.setData({ type: "FeatureCollection", features });
  };
  const clear = () => {
    label?.remove();
    label = null;
    if (lit !== null) light([]);
    lit = null;
  };
  const look = (point: Point, at: { lng: number; lat: number }) => {
    const now = layers();
    if (paused()) {
      clear();
      return;
    }
    const found = featuresAt(map, point);
    map.getCanvas().style.cursor = hitAmong(found, now, clickable) ? "pointer" : "";
    const hit = now.some(hovers) ? hitAmong(found, now, hovers) : null;
    if (!hit) {
      clear();
      return;
    }
    const kind = hoverOf(hit.layer);
    const text = kind === "highlight" ? "" : hoverText(hit);
    if (text) {
      label ??= new PopupClass({
        closeButton: false,
        closeOnClick: false,
        className: "karta-hover-label",
        offset: 12,
        maxWidth: "16rem",
      });
      label.setLngLat(at).setText(text);
      if (!label.isOpen()) label.addTo(map);
    } else {
      label?.remove();
      label = null;
    }
    if (kind === "label") {
      if (lit !== null) light([]);
      lit = null;
      return;
    }
    const { feature } = hit;
    const key = `${feature.layer.id} ${feature.id ?? JSON.stringify(feature.properties)}`;
    if (key === lit) return;
    lit = key;
    // As the line is drawn, beside its place (D-232). The paint is this feature's own, at this zoom.
    const paint = feature.layer.paint as { "line-offset"?: number } | undefined;
    if (map.getLayer("viewer-hover-line"))
      map.setPaintProperty("viewer-hover-line", "line-offset", paint?.["line-offset"] ?? 0);
    light(whole(map, hit));
  };
  // A finger doesn't hover. After a tap the browser still sends a mouse move, for old
  // pages: without this, the hover label would open under the popup of the tap.
  let finger = false;
  const pointer = (event: PointerEvent) => {
    finger = event.pointerType === "touch";
    if (finger) leave();
  };
  const move = (event: { point: Point; lngLat: { lng: number; lat: number } }) => {
    if (finger) return;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => look(event.point, event.lngLat));
  };
  const leave = () => {
    cancelAnimationFrame(frame);
    clear();
    // While the map is dragged, the hand is MapLibre's own.
    if (!paused()) map.getCanvas().style.cursor = "";
  };
  const container = map.getCanvasContainer();
  container.addEventListener("pointerdown", pointer, true);
  container.addEventListener("pointermove", pointer, true);
  map.on("mousemove", move);
  map.on("mouseout", leave);
  // The features under the pointer change with the map.
  map.on("movestart", leave);
  return () => {
    cancelAnimationFrame(frame);
    label?.remove();
    container.removeEventListener("pointerdown", pointer, true);
    container.removeEventListener("pointermove", pointer, true);
    map.off("mousemove", move);
    map.off("mouseout", leave);
    map.off("movestart", leave);
  };
}
