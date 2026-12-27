import type { Map as MapLibreMap } from "maplibre-gl";

/**
 * Gives a new map its box's size where the box changed before the browser's
 * first word of it: a page's side panels come right after the map.
 *
 * MapLibre compares that first size with its camera's. Once a globe's style is in,
 * the camera has the new size already and the canvas does not, so it leaves the
 * canvas as it is, drawn stretched into the box (mostly in WebKit, 6.23.1). Later
 * changes it follows itself. The view is untouched: its centre and zoom stay.
 *
 * Returns what stops it, for a map that goes before.
 */
export function takeFirstSize(map: MapLibreMap): () => void {
  if (typeof ResizeObserver === "undefined") return () => {};
  const box = map.getContainer();
  const observer = new ResizeObserver(() => {
    observer.disconnect();
    // Out of view: the map keeps its size until it is shown, as MapLibre does.
    if (!box.clientWidth || !box.clientHeight) return;
    const { width, height } = map.getCanvas().style;
    if (width !== `${box.clientWidth}px` || height !== `${box.clientHeight}px`) map.resize();
  });
  observer.observe(box);
  return () => observer.disconnect();
}
