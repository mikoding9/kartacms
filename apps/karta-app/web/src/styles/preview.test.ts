import { describe, expect, it, vi } from "vitest";
import { applyPreview } from "./preview.ts";

function fakeMap(ids: string[]) {
  const layers = ids.map((id) => ({ id }));
  return {
    layers,
    getStyle: () => ({ layers: [...layers] }),
    removeLayer: vi.fn((id: string) => {
      layers.splice(
        layers.findIndex((layer) => layer.id === id),
        1,
      );
    }),
    addLayer: vi.fn((layer: { id: string }, beforeId?: string) => {
      if (layer.id.endsWith(":bad")) throw new Error("invalid");
      const at = beforeId ? layers.findIndex((item) => item.id === beforeId) : layers.length;
      layers.splice(at, 0, { id: layer.id });
    }),
  };
}

describe("applyPreview", () => {
  it("swaps the layer's style layers in place and can be applied again", () => {
    const map = fakeMap(["bg", "karta:roads:line", "labels"]);
    applyPreview(map, "roads", [
      { id: "casing", type: "line" },
      { id: "line", type: "line" },
    ]);
    expect(map.layers.map((layer) => layer.id)).toEqual([
      "bg",
      "karta:roads:casing",
      "karta:roads:line",
      "labels",
    ]);
    expect(map.addLayer).toHaveBeenCalledWith(
      expect.objectContaining({ source: "karta:roads", "source-layer": "roads" }),
      "labels",
    );
    applyPreview(map, "roads", [{ id: "fill", type: "fill" }]);
    expect(map.layers.map((layer) => layer.id)).toEqual(["bg", "karta:roads:fill", "labels"]);
  });

  it("counts layers MapLibre refuses and adds the rest", () => {
    const map = fakeMap(["karta:roads:line"]);
    const failed = applyPreview(map, "roads", [
      { id: "bad", type: "line" },
      { id: "ok", type: "line" },
    ]);
    expect(failed).toBe(1);
    expect(map.layers.map((layer) => layer.id)).toEqual(["karta:roads:ok"]);
  });
});
