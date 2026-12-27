/** Where the pointer is and how far the map is zoomed in, for whoever draws the map (D-202). */
import type { Map as MapLibreMap, MapMouseEvent } from "maplibre-gl";
import { useEffect, useState } from "react";
import { cx } from "../../layers/shared.tsx";
import { GLASS } from "./EditorDrawer.tsx";

/** The scale at the map's centre as 1:n, for 96 px to the inch, to two digits. */
export function scaleOf(zoom: number, latitude: number): number {
  const metresPerPixel =
    (40_075_016.686 * Math.cos((latitude * Math.PI) / 180)) / (512 * 2 ** zoom);
  return Number(((metresPerPixel * 96) / 0.0254).toPrecision(2));
}

export function MapReadout({
  map,
  small = false,
}: {
  map: MapLibreMap | null;
  /** Shown on a narrow screen too, as the zoom and the scale only: for a preview, where a zoom is typed beside it. */
  small?: boolean;
}) {
  const [camera, setCamera] = useState<{ zoom: number; lat: number } | null>(null);
  const [pointer, setPointer] = useState<{ lng: number; lat: number } | null>(null);
  useEffect(() => {
    if (!map) return;
    const onMove = () => setCamera({ zoom: map.getZoom(), lat: map.getCenter().lat });
    const onPointer = (event: MapMouseEvent) => setPointer(event.lngLat.wrap());
    const onOut = () => setPointer(null);
    onMove();
    map.on("move", onMove);
    map.on("mousemove", onPointer);
    map.on("mouseout", onOut);
    return () => {
      map.off("move", onMove);
      map.off("mousemove", onPointer);
      map.off("mouseout", onOut);
    };
  }, [map]);
  if (!camera) return null;
  return (
    <p
      className={cx(
        GLASS,
        "pointer-events-none absolute bottom-2.5 left-32 z-10 rounded-md px-2 py-0.5 text-xs text-neutral-700 tabular-nums",
        !small && "max-md:hidden",
      )}
    >
      Zoom {camera.zoom.toFixed(1)} · 1:{scaleOf(camera.zoom, camera.lat).toLocaleString("en")}
      {pointer && !small && ` · ${pointer.lat.toFixed(5)}, ${pointer.lng.toFixed(5)}`}
    </p>
  );
}
