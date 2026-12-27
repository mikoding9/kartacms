/** What a click and the pointer do on a map's features (D-206), as its author set it. */
import type { GeoJSONSource, MapGeoJSONFeature, Map as MapLibreMap, Point } from "maplibre-gl";
import { Popup } from "maplibre-gl";
import { fillText } from "../fields/fillText.ts";
import { popupHeading } from "../fields/popup.ts";
import { featuresAt } from "../map/featuresAt.ts";
import { KARTA_PREFIX, layerOfStyleLayer, type ViewerLayer } from "./style.ts";

interface Piece {
  type: "Feature";
  properties: Record<string, never>;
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
    filter: ["==", ["geometry-type"], "Polygon"],
    // Without an outline: the features come cut at the tiles' edges.
    paint: { "fill-color": COLOR, "fill-opacity": 0.35, "fill-antialias": false },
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
  const pieces =
    feature.id === undefined || !layer
      ? [feature]
      : map
          .queryRenderedFeatures({
            layers: layer.styleLayerIds.filter((id) => map.getLayer(id)),
          })
          .filter((other) => other.id === feature.id);
  return pieces.map(({ geometry }) => ({ type: "Feature", properties: {}, geometry }));
}

/**
 * Follows the pointer, once per frame. `layers` is asked each time; `paused` while
 * something else needs the pointer. Answers how to stop.
 */
export function followPointer(
  map: MapLibreMap,
  layers: () => readonly ViewerLayer[],
  paused: () => boolean,
): () => void {
  let frame = 0;
  let label: Popup | null = null;
  let lit: string | null = null;

  const light = (features: Piece[]) => {
    const source = map.getSource(HOVER_SOURCE) as GeoJSONSource | undefined;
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
      label ??= new Popup({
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
