/**
 * MapLibre for the map viewer, in one module that loads beside it: the page with its title
 * and layers shows while MapLibre, the largest part by far, is still on its way.
 */
import "maplibre-gl/dist/maplibre-gl.css";
import { setWorkerUrl } from "maplibre-gl";
import maplibreWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import { registerPmtilesProtocol } from "../map/pmtilesProtocol.ts";

setWorkerUrl(maplibreWorkerUrl);
registerPmtilesProtocol();

export { AttributionControl, Map, NavigationControl, Popup } from "maplibre-gl";
