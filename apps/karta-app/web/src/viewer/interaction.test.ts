/** The highlight of the feature under the pointer lies where the feature is drawn (D-232). */
import type { Map as MapLibreMap } from "maplibre-gl";
import { expect, it, vi } from "vitest";
import { followPointer } from "./interaction.ts";
import type { ViewerLayer } from "./style.ts";

vi.mock("../map/featuresAt.ts", () => ({ featuresAt: () => found }));
let found: unknown[] = [];

it("draws the highlight with the offset of the line under the pointer", () => {
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => {
    run();
    return 0;
  });
  const listeners: Record<string, (event: unknown) => void> = {};
  const setPaintProperty = vi.fn();
  const canvas = document.createElement("canvas");
  const map = {
    getCanvas: () => canvas,
    getCanvasContainer: () => document.createElement("div"),
    getSource: () => ({ setData: vi.fn() }),
    getLayer: () => ({}),
    setPaintProperty,
    on: (name: string, run: (event: unknown) => void) => {
      listeners[name] = run;
    },
    off: vi.fn(),
  } as unknown as MapLibreMap;
  const layer = {
    slug: "roads",
    styleLayerIds: ["karta:roads:line"],
    interaction: { hover: "highlight" },
  } as unknown as ViewerLayer;
  const stop = followPointer(
    map,
    () => [layer],
    () => false,
  );
  const over = (kind: string, paint: object) => {
    found = [
      {
        layer: { id: "karta:roads:line", paint },
        properties: { kind },
        geometry: { type: "LineString", coordinates: [] },
      },
    ];
    listeners.mousemove?.({ point: {}, lngLat: { lng: 0, lat: 0 } });
    return setPaintProperty.mock.lastCall;
  };
  expect(over("a", { "line-offset": -6 })).toEqual(["viewer-hover-line", "line-offset", -6]);
  // The next one has none of its own.
  expect(over("b", { "line-width": 2 })).toEqual(["viewer-hover-line", "line-offset", 0]);
  stop();
  vi.unstubAllGlobals();
});
