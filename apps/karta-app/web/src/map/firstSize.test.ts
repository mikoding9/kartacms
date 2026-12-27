import type { Map as MapLibreMap } from "maplibre-gl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { takeFirstSize } from "./firstSize.ts";

afterEach(() => vi.unstubAllGlobals());

function setUp(canvas: [number, number], box: [number, number]) {
  let tell = () => {};
  const disconnect = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        tell = callback;
      }
      observe() {}
      disconnect = disconnect;
    },
  );
  const resize = vi.fn();
  const map = {
    getContainer: () => ({ clientWidth: box[0], clientHeight: box[1] }),
    getCanvas: () => ({ style: { width: `${canvas[0]}px`, height: `${canvas[1]}px` } }),
    resize,
  } as unknown as MapLibreMap;
  const stop = takeFirstSize(map);
  return { tell: () => tell(), resize, disconnect, stop };
}

describe("takeFirstSize", () => {
  it("resizes a map whose box has changed since it was made, once", () => {
    const { tell, resize, disconnect } = setUp([1280, 900], [960, 833]);
    tell();
    expect(resize).toHaveBeenCalledOnce();
    expect(disconnect).toHaveBeenCalled();
  });

  it("leaves a map alone that has its box's size, or whose box is hidden", () => {
    const same = setUp([960, 833], [960, 833]);
    same.tell();
    expect(same.resize).not.toHaveBeenCalled();
    const hidden = setUp([400, 300], [0, 0]);
    hidden.tell();
    expect(hidden.resize).not.toHaveBeenCalled();
  });

  it("stops with the map", () => {
    const { stop, disconnect } = setUp([1, 1], [2, 2]);
    stop();
    expect(disconnect).toHaveBeenCalled();
  });
});
