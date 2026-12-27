import { describe, expect, it } from "vitest";
import geometryStyle from "../../../../../packages/schemas/styles/geometry.json";
import rasterStyle from "../../../../../packages/schemas/styles/raster.json";
import type { StyleLayer, StyleSpec } from "../api/types.ts";
import { applyOpacity } from "../maps/opacity.ts";
import { namespaceLayers } from "../maps/overlay.ts";
import {
  defaultDrawing,
  modelOf,
  modelToLayers,
  modelToSpec,
  readModel,
  visualState,
} from "./model.ts";
import { previewLayers } from "./preview.ts";
import { parseSpec } from "./spec.ts";

/** geometry.json for one source layer, as the server starts a remote vector style. */
const remoteStarting = (sourceLayer: string): StyleSpec => ({
  layers: (geometryStyle as StyleSpec).layers.map((layer) => ({
    ...layer,
    "source-layer": sourceLayer,
  })),
});

describe("parseSpec for remote vector layers (D-095)", () => {
  const text = (layers: StyleLayer[]) => JSON.stringify({ layers });

  it("accepts a source-layer from the layer's list and requires one", () => {
    const ok = parseSpec(text([{ id: "a", type: "line", "source-layer": "roads" }]), {
      sourceLayers: ["roads", "water"],
    });
    expect(ok.ok).toBe(true);
    expect(parseSpec(text([{ id: "a", type: "line" }]), { sourceLayers: ["roads"] })).toMatchObject(
      { ok: false, error: "layers[0] needs a “source-layer”." },
    );
    expect(
      parseSpec(text([{ id: "a", type: "line", "source-layer": "rail" }]), {
        sourceLayers: ["roads"],
      }),
    ).toMatchObject({ ok: false, error: expect.stringMatching(/“rail” is not a source layer/) });
    expect(
      parseSpec(text([{ id: "a", type: "line", source: "x", "source-layer": "roads" }]), {
        sourceLayers: ["roads"],
      }),
    ).toMatchObject({ ok: false });
  });

  it("still refuses source-layer on other layers", () => {
    expect(parseSpec(text([{ id: "a", type: "line", "source-layer": "roads" }]))).toMatchObject({
      ok: false,
    });
    expect(parseSpec(JSON.stringify(rasterStyle)).ok).toBe(true);
  });
});

describe("the visual model on a remote vector layer", () => {
  it("writes the chosen source layer into every style layer and reads it back", () => {
    const model = { ...modelOf(defaultDrawing("geometry")), sourceLayer: "water" };
    const layers = modelToLayers(model, "geometry");
    expect(layers.every((layer) => layer["source-layer"] === "water")).toBe(true);
    expect(readModel(modelToSpec(model, "geometry").metadata)?.sourceLayer).toBe("water");
    expect(modelToLayers(modelOf(defaultDrawing("line")), "line")[0]).not.toHaveProperty(
      "source-layer",
    );
  });

  it("infers a model from a one-source-layer starting style, not from several", () => {
    expect(visualState(remoteStarting("roads"), "geometry", ["roads"])).toMatchObject({
      kind: "model",
      inferred: true,
      model: { sourceLayer: "roads" },
    });
    const both: StyleSpec = {
      layers: [
        ...remoteStarting("roads").layers.map((layer) => ({ ...layer, id: `${layer.id}-roads` })),
        ...remoteStarting("water").layers.map((layer) => ({ ...layer, id: `${layer.id}-water` })),
      ],
    };
    expect(visualState(both, "geometry", ["roads", "water"])).toEqual({ kind: "json-only" });
  });
});

describe("source-layer in previews and the map editor", () => {
  const raster: StyleLayer = { id: "raster", type: "raster", paint: { "raster-opacity": 1 } };
  const own: StyleLayer = { id: "line", type: "line", "source-layer": "roads" };
  const local: StyleLayer = { id: "fill", type: "fill" };

  it("gives rasters none, keeps a remote layer's own, and uses the slug otherwise", () => {
    for (const layers of [
      previewLayers("x", [raster, own, local]),
      namespaceLayers("x", [raster, own, local]),
    ]) {
      expect(layers.map((layer) => [layer.id, layer.source, layer["source-layer"]])).toEqual([
        ["karta:x:raster", "karta:x", undefined],
        ["karta:x:line", "karta:x", "roads"],
        ["karta:x:fill", "karta:x", "x"],
      ]);
      expect(layers[0]).not.toHaveProperty("source-layer");
    }
  });

  it("multiplies a map layer's opacity into raster-opacity", () => {
    expect(applyOpacity(raster, 0.5).paint).toEqual({ "raster-opacity": 0.5 });
    expect(applyOpacity({ id: "r", type: "raster" }, 0.25).paint).toEqual({
      "raster-opacity": 0.25,
    });
  });
});
