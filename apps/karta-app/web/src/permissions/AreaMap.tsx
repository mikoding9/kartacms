/**
 * A small map showing a row rule's area over the layer (D-084): the layer's
 * style with the shared tile token, and the polygon drawn on top. Loaded lazily,
 * like every MapLibre screen.
 */
import "maplibre-gl/dist/maplibre-gl.css";
import {
  type GeoJSONSource,
  type LngLatBoundsLike,
  Map as MapLibreMap,
  setWorkerUrl,
} from "maplibre-gl";
import maplibreWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import { useEffect, useRef, useState } from "react";
import { KARTA_BLUE } from "../brand/colors.ts";
import { layerStyleUrl } from "../map/basemapChoice.ts";
import { registerPmtilesProtocol } from "../map/pmtilesProtocol.ts";
import { currentTileToken, useTileToken } from "../map/tileToken.ts";
import { createTransformRequest } from "../map/transformRequest.ts";
import { Spinner } from "../ui/index.tsx";

setWorkerUrl(maplibreWorkerUrl);
registerPmtilesProtocol();

const SOURCE = "karta-rule-area";

type Geometry = { type: "Polygon" | "MultiPolygon"; coordinates: unknown };

/** [west, south, east, north] of a polygon's positions, or null when there are none. */
export function geometryBounds(geometry: Geometry): [number, number, number, number] | null {
  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;
  const visit = (value: unknown) => {
    if (!Array.isArray(value)) return;
    if (value.length >= 2 && typeof value[0] === "number" && typeof value[1] === "number") {
      west = Math.min(west, value[0]);
      east = Math.max(east, value[0]);
      south = Math.min(south, value[1]);
      north = Math.max(north, value[1]);
      return;
    }
    for (const item of value) visit(item);
  };
  visit(geometry.coordinates);
  return Number.isFinite(west) ? [west, south, east, north] : null;
}

export function AreaMap({ slug, geometry }: { slug: string; geometry: Geometry }) {
  const { token } = useTileToken();
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const [loaded, setLoaded] = useState(false);
  const latest = useRef(geometry);
  latest.current = geometry;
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
      map.addSource(SOURCE, {
        type: "geojson",
        data: { type: "Feature", properties: {}, geometry: latest.current as never },
      });
      map.addLayer({
        id: `${SOURCE}-fill`,
        type: "fill",
        source: SOURCE,
        paint: { "fill-color": KARTA_BLUE, "fill-opacity": 0.15 },
      });
      map.addLayer({
        id: `${SOURCE}-line`,
        type: "line",
        source: SOURCE,
        paint: { "line-color": KARTA_BLUE, "line-width": 2 },
      });
      setLoaded(true);
    });
    return () => {
      mapRef.current = null;
      setLoaded(false);
      map.remove();
    };
  }, [started, slug]);

  // A new polygon: draw it and fit to it.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loaded) return;
    const source = map.getSource(SOURCE) as GeoJSONSource | undefined;
    source?.setData({ type: "Feature", properties: {}, geometry: geometry as never });
    const bounds = geometryBounds(geometry);
    if (bounds) map.fitBounds(bounds as LngLatBoundsLike, { padding: 20, animate: false });
  }, [geometry, loaded]);

  return (
    <div
      role="img"
      aria-label="The area on a map"
      className="relative h-48 w-full overflow-hidden rounded-md border border-neutral-200 bg-neutral-100"
    >
      <div ref={containerRef} className="absolute inset-0" />
      {!loaded && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <Spinner className="size-5 text-neutral-400" />
        </div>
      )}
    </div>
  );
}
