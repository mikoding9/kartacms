/**
 * How far the map is zoomed in and where the pointer is, for whoever draws the map (D-202).
 * In the editor it stands beside the map's name, so that nothing lies below the map.
 */
import type { Map as MapLibreMap, MapMouseEvent } from "maplibre-gl";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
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
  // On a preview it stands in the map's own corner, above the attribution however long that is.
  const [corner, setCorner] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!map || !small) return;
    const element = document.createElement("div");
    element.className = "maplibregl-ctrl";
    element.style.pointerEvents = "none";
    const control = { onAdd: () => element, onRemove: () => element.remove() };
    map.addControl(control, "bottom-right");
    setCorner(element);
    return () => {
      setCorner(null);
      // The map may be gone already, with its controls.
      if (map.hasControl(control)) map.removeControl(control);
    };
  }, [map, small]);
  if (!camera || (small && !corner)) return null;
  const text = (
    <p
      className={cx(
        GLASS,
        "pointer-events-none text-xs text-neutral-700 tabular-nums",
        small
          ? "rounded-md px-2 py-0.5"
          : // As high as the name's box, and one width whether the pointer is on the map or not.
            "flex min-h-[2.75rem] min-w-52 shrink-0 items-center rounded-lg px-3 whitespace-pre max-md:hidden @max-xl:hidden",
      )}
    >
      Zoom {camera.zoom.toFixed(1)}
      {/* Little room: where the pointer is says more than the scale. */}
      <span className={cx(pointer && !small && "@max-3xl:hidden")}>
        {` · 1:${scaleOf(camera.zoom, camera.lat).toLocaleString("en")}`}
      </span>
      {pointer && !small && (
        <span>{` · ${pointer.lat.toFixed(5)}, ${pointer.lng.toFixed(5)}`}</span>
      )}
    </p>
  );
  return corner ? createPortal(text, corner) : text;
}
