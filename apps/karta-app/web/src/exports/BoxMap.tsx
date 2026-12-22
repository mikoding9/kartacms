/**
 * A small map for an export's area (D-097): the layer with its default style,
 * the box drawn on top. "Draw a box" turns dragging into drawing; "Use this
 * view" takes the map's bounds. Loaded lazily, like every MapLibre screen.
 */
import "maplibre-gl/dist/maplibre-gl.css";
import {
  type GeoJSONSource,
  type LngLatBoundsLike,
  Map as MapLibreMap,
  type MapMouseEvent,
  setWorkerUrl,
} from "maplibre-gl";
import maplibreWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import { useEffect, useRef, useState } from "react";
import { LuScan, LuSquareDashed } from "react-icons/lu";
import { MAP_DRAW } from "../brand/colors.ts";
import { layerStyleUrl } from "../map/basemapChoice.ts";
import { registerPmtilesProtocol } from "../map/pmtilesProtocol.ts";
import { currentTileToken, useTileToken } from "../map/tileToken.ts";
import { createTransformRequest } from "../map/transformRequest.ts";
import { Button, Spinner, Toggle } from "../ui/index.tsx";
import type { BBox } from "./formats.ts";

setWorkerUrl(maplibreWorkerUrl);
registerPmtilesProtocol();

const SOURCE = "karta-export-box";

const round = (value: number) => Math.round(value * 1e5) / 1e5;
const clampLat = (value: number) => Math.min(Math.max(value, -90), 90);
const clampLon = (value: number) => Math.min(Math.max(value, -180), 180);

function boxFeature(box: BBox | null) {
  if (!box) return { type: "FeatureCollection" as const, features: [] };
  const [west, south, east, north] = box;
  return {
    type: "Feature" as const,
    properties: {},
    geometry: {
      type: "Polygon" as const,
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

function toBox(a: { lng: number; lat: number }, b: { lng: number; lat: number }): BBox {
  return [
    round(clampLon(Math.min(a.lng, b.lng))),
    round(clampLat(Math.min(a.lat, b.lat))),
    round(clampLon(Math.max(a.lng, b.lng))),
    round(clampLat(Math.max(a.lat, b.lat))),
  ];
}

export function BoxMap({
  slug,
  box,
  onChange,
}: {
  slug: string;
  box: BBox | null;
  onChange: (box: BBox) => void;
}) {
  const { token } = useTileToken();
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [drawing, setDrawing] = useState(false);
  const latest = useRef({ box, onChange });
  latest.current = { box, onChange };
  const started = token !== undefined;

  useEffect(() => {
    const container = containerRef.current;
    if (!started || !container) return;
    let map: MapLibreMap;
    try {
      map = new MapLibreMap({
        container,
        style: layerStyleUrl(slug, null),
        transformRequest: createTransformRequest(currentTileToken),
        attributionControl: false,
      });
    } catch {
      return;
    }
    mapRef.current = map;
    map.on("style.load", () => {
      map.addSource(SOURCE, { type: "geojson", data: boxFeature(latest.current.box) as never });
      map.addLayer({
        id: `${SOURCE}-fill`,
        type: "fill",
        source: SOURCE,
        paint: { "fill-color": MAP_DRAW, "fill-opacity": 0.15 },
      });
      map.addLayer({
        id: `${SOURCE}-line`,
        type: "line",
        source: SOURCE,
        paint: { "line-color": MAP_DRAW, "line-width": 2 },
      });
      const start = latest.current.box;
      if (start) map.fitBounds(start as LngLatBoundsLike, { padding: 20, animate: false });
      setLoaded(true);
    });
    return () => {
      mapRef.current = null;
      setLoaded(false);
      map.remove();
    };
  }, [started, slug]);

  // The box as it is now.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loaded) return;
    (map.getSource(SOURCE) as GeoJSONSource | undefined)?.setData(boxFeature(box) as never);
  }, [box, loaded]);

  // Drawing: press, drag, release. Panning is off meanwhile.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loaded || !drawing) return;
    map.dragPan.disable();
    map.getCanvas().style.cursor = "crosshair";
    let from: { lng: number; lat: number } | null = null;
    const source = () => map.getSource(SOURCE) as GeoJSONSource | undefined;
    const down = (event: MapMouseEvent) => {
      from = event.lngLat;
    };
    const move = (event: MapMouseEvent) => {
      if (from) source()?.setData(boxFeature(toBox(from, event.lngLat)) as never);
    };
    const up = (event: MapMouseEvent) => {
      if (!from) return;
      const next = toBox(from, event.lngLat);
      from = null;
      setDrawing(false);
      if (next[0] < next[2] && next[1] < next[3]) latest.current.onChange(next);
      else source()?.setData(boxFeature(latest.current.box) as never);
    };
    map.on("mousedown", down);
    map.on("mousemove", move);
    map.on("mouseup", up);
    return () => {
      map.off("mousedown", down);
      map.off("mousemove", move);
      map.off("mouseup", up);
      map.dragPan.enable();
      map.getCanvas().style.cursor = "";
    };
  }, [drawing, loaded]);

  function takeView() {
    const bounds = mapRef.current?.getBounds();
    if (!bounds) return;
    onChange(toBox(bounds.getSouthWest(), bounds.getNorthEast()));
  }

  return (
    <div className="space-y-2">
      <div
        role="img"
        aria-label="The export area on a map"
        className="relative h-56 w-full overflow-hidden rounded-md border border-neutral-200 bg-neutral-100"
      >
        <div ref={containerRef} className="absolute inset-0" />
        {!loaded && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <Spinner className="size-5 text-neutral-400" />
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Toggle
          disabled={!loaded}
          pressed={drawing}
          onPressedChange={setDrawing}
          className="border border-neutral-300 px-3 py-1.5 data-pressed:border-primary-600"
        >
          <LuSquareDashed className="size-4" aria-hidden />
          {drawing ? "Drag on the map…" : "Draw a box"}
        </Toggle>
        <Button disabled={!loaded} onClick={takeView}>
          <LuScan className="size-4" aria-hidden />
          Use this view
        </Button>
      </div>
    </div>
  );
}
