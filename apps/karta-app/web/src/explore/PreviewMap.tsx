/**
 * The preview map of a public layer: its style (with the basemap) loaded by
 * URL, fitted to the layer's extent. Cooperative gestures, so the page still
 * scrolls over the map on a phone.
 */
import "maplibre-gl/dist/maplibre-gl.css";
import {
  AttributionControl,
  type LngLatBoundsLike,
  Map as MapLibreMap,
  NavigationControl,
  setWorkerUrl,
} from "maplibre-gl";
import maplibreWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import { useEffect, useRef, useState } from "react";
import { registerPmtilesProtocol } from "../map/pmtilesProtocol.ts";

setWorkerUrl(maplibreWorkerUrl);
registerPmtilesProtocol();

/** Web Mercator stops short of the poles. */
const MAX_LAT = 85;

/** The extent as MapLibre bounds, clamped to what Web Mercator shows; null if unusable. */
export function previewBounds(
  extent: [number, number, number, number] | null,
): LngLatBoundsLike | null {
  if (!extent || extent.some((value) => !Number.isFinite(value))) return null;
  const clampLat = (value: number) => Math.max(-MAX_LAT, Math.min(MAX_LAT, value));
  const clampLng = (value: number) => Math.max(-180, Math.min(180, value));
  const [w, s, e, n] = extent;
  return [
    [clampLng(w), clampLat(s)],
    [clampLng(e), clampLat(n)],
  ];
}

export function PreviewMap({
  styleUrl,
  extent,
  title,
  className = "h-72 sm:h-96 lg:h-[28rem]",
}: {
  styleUrl: string;
  extent: [number, number, number, number] | null;
  title: string;
  /** The height. */
  className?: string;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [webglFailed, setWebglFailed] = useState(false);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const bounds = previewBounds(extent);
    let map: MapLibreMap;
    try {
      map = new MapLibreMap({
        container,
        style: styleUrl,
        ...(bounds
          ? { bounds, fitBoundsOptions: { padding: 24, maxZoom: 16 } }
          : { center: [0, 20], zoom: 1 }),
        attributionControl: false,
        cooperativeGestures: true,
      });
    } catch {
      setWebglFailed(true);
      return;
    }
    map.addControl(new NavigationControl({ showCompass: false }), "top-right");
    map.addControl(new AttributionControl({ compact: true }), "bottom-right");
    return () => map.remove();
  }, [styleUrl, extent]);

  return (
    <section
      aria-label={`Preview map: ${title}`}
      className={`relative overflow-hidden rounded-lg border border-neutral-200 bg-neutral-100 ${className}`}
    >
      <div ref={containerRef} className="h-full w-full" />
      {webglFailed && (
        <p
          role="alert"
          className="absolute inset-0 flex items-center justify-center p-6 text-center text-sm text-neutral-600"
        >
          This browser cannot show maps (WebGL unavailable).
        </p>
      )}
    </section>
  );
}
