/**
 * The `pmtiles://` protocol for MapLibre (D-095): unproxied remote PMTiles
 * layers point their sources at `pmtiles://<url>`. Every module that creates
 * a MapLibre map calls this, so it stays in the lazy MapLibre chunk; the
 * protocol is registered once per page.
 */
import { addProtocol } from "maplibre-gl";
import { Protocol } from "pmtiles";

let registered = false;

export function registerPmtilesProtocol(): void {
  if (registered) return;
  registered = true;
  addProtocol("pmtiles", new Protocol().tile);
}
