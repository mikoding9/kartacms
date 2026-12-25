import type { StyleSpecification } from "maplibre-gl";
import { expect, it, vi } from "vitest";
import { applyBasemapLook, applyScene, plainStyle } from "./canvasScene.ts";

const STYLE = {
  version: 8,
  sources: {},
  layers: [
    { id: "ground", type: "background", paint: { "background-color": "#eeeeee" } },
    { id: "lake", type: "fill", "source-layer": "water", paint: { "fill-color": "#0000ff" } },
    { id: "karta:parks:fill", type: "fill" },
  ],
} as unknown as StyleSpecification;

const fakeMap = () => ({
  getLayer: () => ({}),
  setPaintProperty: vi.fn(),
  setLayoutProperty: vi.fn(),
  setMaxPitch: vi.fn(),
  setProjection: vi.fn(),
  setSky: vi.fn(),
  setLight: vi.fn(),
});

it("changes only what differs in the basemap, and takes it back", () => {
  const map = fakeMap();
  const plain = plainStyle(STYLE);
  expect(plain.base.map((layer) => layer.id)).toEqual(["ground", "lake"]);
  applyBasemapLook(map, plain, undefined);
  expect(map.setPaintProperty).not.toHaveBeenCalled();

  applyBasemapLook(map, plain, { groups: { water: { color: "#ff0000" } } });
  expect(map.setPaintProperty).toHaveBeenCalledExactlyOnceWith(
    "lake",
    "fill-color",
    "hsla(0, 100%, 50%, 1)",
  );
  applyBasemapLook(map, plain, { groups: { water: { hidden: true } } });
  expect(map.setPaintProperty).toHaveBeenLastCalledWith("lake", "fill-color", "#0000ff");
  expect(map.setLayoutProperty).toHaveBeenLastCalledWith("lake", "visibility", "none");
  applyBasemapLook(map, plain, undefined);
  expect(map.setLayoutProperty).toHaveBeenLastCalledWith("lake", "visibility", "visible");
});

it("sets the scene, and the basemap's own again without one", () => {
  const map = fakeMap();
  const plain = plainStyle({ ...STYLE, sky: { "sky-color": "#123456" } });
  applyScene(map, plain, { globe: true, sky: { color: "#ff8800" } });
  expect(map.setProjection).toHaveBeenLastCalledWith({ type: "globe" });
  expect(map.setSky).toHaveBeenLastCalledWith(expect.objectContaining({ "sky-color": "#ff8800" }));
  expect(map.setMaxPitch).toHaveBeenLastCalledWith(85);
  // On a globe, terrain would hide the names.
  applyScene(map, plain, { globe: true, terrain: { layer: "l1" } });
  expect(map.setProjection).toHaveBeenLastCalledWith({ type: "mercator" });
  applyScene(map, plain, undefined);
  expect(map.setMaxPitch).toHaveBeenLastCalledWith(60);
  expect(map.setProjection).toHaveBeenLastCalledWith({ type: "mercator" });
  expect(map.setSky).toHaveBeenLastCalledWith({ "sky-color": "#123456" });
});
