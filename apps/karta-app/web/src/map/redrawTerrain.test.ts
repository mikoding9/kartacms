import { expect, it, vi } from "vitest";
import { redrawTerrain } from "./redrawTerrain.ts";

function fakeMap(terrain: { source: string; exaggeration: number } | null) {
  const idle: (() => void)[] = [];
  const map = {
    getTerrain: () => terrain as never,
    setTerrain: vi.fn(),
    once: vi.fn((_: string, done: () => void) => void idle.push(done)) as never,
  };
  return { map, idle };
}

it("sets the terrain anew at once, and once more when the map is at rest", () => {
  const terrain = { source: "heights", exaggeration: 2 };
  const { map, idle } = fakeMap(terrain);
  redrawTerrain(map);
  redrawTerrain(map);
  expect(map.setTerrain).toHaveBeenCalledTimes(4);
  expect(idle).toHaveLength(1);
  idle[0]?.();
  expect(map.setTerrain.mock.calls.slice(4)).toEqual([[null], [terrain]]);
});

it("does nothing without a terrain", () => {
  const { map, idle } = fakeMap(null);
  redrawTerrain(map);
  expect(map.setTerrain).not.toHaveBeenCalled();
  expect(idle).toHaveLength(0);
});
