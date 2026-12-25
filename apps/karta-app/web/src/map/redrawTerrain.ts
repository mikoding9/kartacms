import type { Map as MapLibreMap } from "maplibre-gl";

type TerrainMap = Pick<MapLibreMap, "getTerrain" | "setTerrain" | "once">;

const waiting = new WeakSet<TerrainMap>();

/**
 * MapLibre keeps a picture of the ground for each tile of a terrain, and shows it
 * on after the paint of a layer changed. Terrain that is set anew has none. Colours
 * fade into each other, so it is drawn now, and again when the map has come to rest.
 */
export function redrawTerrain(map: TerrainMap): void {
  if (!map.getTerrain()) return;
  setAnew(map);
  if (waiting.has(map)) return;
  waiting.add(map);
  map.once("idle", () => {
    waiting.delete(map);
    setAnew(map);
  });
}

function setAnew(map: TerrainMap): void {
  const terrain = map.getTerrain();
  if (!terrain) return;
  map.setTerrain(null);
  map.setTerrain(terrain);
}
