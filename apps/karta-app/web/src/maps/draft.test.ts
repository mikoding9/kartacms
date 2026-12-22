import { describe, expect, it } from "vitest";
import type { MapLayerInput } from "../api/types.ts";
import {
  basemapParam,
  mapStyleUrl,
  moveLayer,
  moveLayerTo,
  saveBody,
  unionExtent,
  validateDraft,
  viewFromCamera,
  withBasemapValue,
} from "./draft.ts";

const layer = (layerId: string): MapLayerInput => ({
  layerId,
  styleId: null,
  visible: true,
  opacity: 1,
});
const ids = (layers: MapLayerInput[]) => layers.map((item) => item.layerId);

const DRAFT = {
  title: " Parks ",
  slug: "parks",
  description: "  ",
  keywords: ["parks", "green"],
  basemapId: null,
  noBasemap: false,
  view: null,
  layers: [layer("a"), layer("b")],
};

describe("map draft", () => {
  it("moves layers within bounds", () => {
    const layers = [layer("a"), layer("b"), layer("c")];
    expect(ids(moveLayer(layers, "a", 1))).toEqual(["b", "a", "c"]);
    expect(ids(moveLayer(layers, "c", 1))).toEqual(["a", "b", "c"]);
    expect(moveLayer(layers, "c", 1)).toBe(layers);
    expect(ids(moveLayerTo(layers, "c", 0))).toEqual(["c", "a", "b"]);
  });

  it("builds the save body with trimmed fields", () => {
    expect(saveBody(DRAFT, 4)).toEqual({
      revision: 4,
      slug: "parks",
      title: "Parks",
      description: null,
      keywords: ["parks", "green"],
      basemapId: null,
      noBasemap: false,
      view: null,
      layers: [layer("a"), layer("b")],
    });
  });

  it("validates title, slug and description", () => {
    expect(validateDraft(DRAFT)).toEqual({});
    expect(validateDraft({ ...DRAFT, title: "", slug: "Not ok" })).toEqual({
      title: expect.any(String),
      slug: expect.any(String),
    });
  });

  it("spells the basemap choice", () => {
    expect(withBasemapValue(DRAFT, "none")).toMatchObject({ basemapId: null, noBasemap: true });
    expect(withBasemapValue(DRAFT, "bm")).toMatchObject({ basemapId: "bm", noBasemap: false });
    const saved = { basemapId: null, noBasemap: false };
    expect(basemapParam(saved, saved, "def")).toBeNull();
    expect(basemapParam({ basemapId: null, noBasemap: true }, saved, "def")).toBe("none");
    expect(basemapParam({ basemapId: "bm", noBasemap: false }, saved, "def")).toBe("bm");
    expect(basemapParam(saved, { basemapId: "bm", noBasemap: false }, "def")).toBe("def");
    expect(mapStyleUrl("my map", "none")).toBe("/pub/maps/my%20map/style.json?basemap=none");
  });

  it("rounds and bounds a camera", () => {
    expect(
      viewFromCamera({ lng: 190.1234567, lat: 89, zoom: 7.4567, bearing: -190, pitch: 30.04 }),
    ).toEqual({ center: [-169.876543, 85.06], zoom: 7.46, bearing: 170, pitch: 30 });
  });

  it("unions extents", () => {
    expect(
      unionExtent([{ extent: [0, 0, 10, 10] }, { extent: null }, { extent: [-5, 2, 3, 20] }]),
    ).toEqual([-5, 0, 10, 20]);
    expect(unionExtent([{ extent: null }])).toBeNull();
  });
});
