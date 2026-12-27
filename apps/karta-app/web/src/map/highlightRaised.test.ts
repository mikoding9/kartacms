import type { LayerSpecification } from "maplibre-gl";
import { describe, expect, it } from "vitest";
import { applyRaisedHighlight } from "./highlightRaised.ts";

const raised = {
  id: "karta:b:raised",
  type: "fill-extrusion",
  source: "karta:b",
  "source-layer": "b",
  paint: { "fill-extrusion-height": ["get", "h"], "fill-extrusion-color": "#111111" },
} as unknown as LayerSpecification;

function mapOf(layers: LayerSpecification[]) {
  return {
    layers,
    getStyle: () => ({ layers: [...layers] }),
    addLayer: (layer: LayerSpecification) => layers.push(layer),
    removeLayer: (id: string) =>
      layers.splice(
        layers.findIndex((l) => l.id === id),
        1,
      ),
  };
}

describe("the selected feature of a raised layer (D-234)", () => {
  it("is drawn once more, as high as its layer draws it, and only while it is selected", () => {
    const map = mapOf([
      { ...raised, filter: ["has", "h"] } as LayerSpecification,
      { ...raised, id: "other", source: "basemap" } as LayerSpecification,
      { id: "fill", type: "fill", source: "karta:b" } as LayerSpecification,
    ]);
    applyRaisedHighlight(map, "karta:b", { id: 7, field: "fid" });
    applyRaisedHighlight(map, "karta:b", { id: 8, field: "fid" });
    expect(map.layers).toHaveLength(4);
    expect(map.layers[3]).toMatchObject({
      source: "karta:b",
      "source-layer": "b",
      filter: [
        "all",
        ["has", "h"],
        ["any", ["==", ["to-string", ["id"]], "8"], ["==", ["to-string", ["get", "fid"]], "8"]],
      ],
      paint: { "fill-extrusion-height": ["get", "h"], "fill-extrusion-opacity": 0.6 },
    });
    applyRaisedHighlight(map, "karta:b", null);
    expect(map.layers.map(({ id }) => id)).toEqual(["karta:b:raised", "other", "fill"]);
  });
});
