import { describe, expect, it } from "vitest";
import {
  fetchMapStyle,
  fitTarget,
  kartaBounds,
  layerOfStyleLayer,
  readViewerMeta,
  visibilityChanges,
} from "./style.ts";

const LAYERS = [
  {
    layerId: "l1",
    slug: "parks",
    title: "Parks",
    styleLayerIds: ["karta:parks:fill", "karta:parks:line"],
    visible: true,
    opacity: 1,
    popupTitle: "name",
    fields: [{ name: "name", kind: "text", label: "Name" }, { name: "x" }, "y"],
  },
  { layerId: "l2", slug: "roads", title: "", styleLayerIds: ["karta:roads:a"], visible: false },
  { slug: 3 },
];

describe("readViewerMeta", () => {
  it("reads the title, description and layers", () => {
    const meta = readViewerMeta({
      name: "City",
      metadata: { "karta:description": "Green spaces", "karta:layers": LAYERS },
    });
    expect(meta.title).toBe("City");
    expect(meta.description).toBe("Green spaces");
    expect(meta.layers).toEqual([
      {
        layerId: "l1",
        slug: "parks",
        title: "Parks",
        styleLayerIds: ["karta:parks:fill", "karta:parks:line"],
        visible: true,
        fields: [{ name: "name", kind: "text", label: "Name" }],
        popupTitle: "name",
      },
      {
        layerId: "l2",
        slug: "roads",
        title: "roads",
        styleLayerIds: ["karta:roads:a"],
        visible: false,
        fields: [],
        popupTitle: null,
      },
    ]);
    expect(layerOfStyleLayer(meta.layers, "karta:parks:line")?.title).toBe("Parks");
  });

  it("copes with missing metadata", () => {
    expect(readViewerMeta({})).toEqual({
      title: "Map",
      mapSlug: null,
      description: null,
      layers: [],
      search: { features: false, places: false },
    });
  });

  it("reads what the search box offers (D-134, D-135)", () => {
    const meta = (search: unknown, slug?: string) =>
      readViewerMeta({ metadata: { "karta:search": search, "karta:mapSlug": slug } });
    expect(meta({ features: true, places: true }, "city")).toMatchObject({
      mapSlug: "city",
      search: { features: true, places: true },
    });
    // Feature search needs the map's slug.
    expect(meta({ features: true, places: false }).search).toEqual({
      features: false,
      places: false,
    });
    expect(meta("yes", "city").search).toEqual({ features: false, places: false });
    expect(readViewerMeta({ name: "X", metadata: { "karta:description": "  " } }).description).toBe(
      null,
    );
  });
});

describe("fitTarget", () => {
  it("prefers the style's camera", () => {
    expect(fitTarget({ center: [13.4, 52.5], zoom: 11, bearing: 10, sources: {} })).toEqual({
      kind: "camera",
      center: [13.4, 52.5],
      zoom: 11,
      bearing: 10,
      pitch: 0,
    });
  });

  it("falls back to the union of the kartaCMS sources' bounds", () => {
    const sources = {
      basemap: { type: "vector", bounds: [-180, -85, 180, 85] },
      "karta:a": { type: "vector", bounds: [0, 0, 10, 10] },
      "karta:b": { type: "vector", bounds: [5, -5, 20, 8] },
      "karta:c": { type: "vector" },
    } as never;
    expect(kartaBounds({ sources })).toEqual([0, -5, 20, 10]);
    expect(fitTarget({ sources })).toEqual({ kind: "bounds", bounds: [0, -5, 20, 10] });
    expect(fitTarget({ sources: {} })).toBeNull();
  });
});

describe("visibilityChanges", () => {
  it("toggles every style layer of a map layer", () => {
    const layer = readViewerMeta({ metadata: { "karta:layers": LAYERS } }).layers[0];
    if (!layer) throw new Error("no layer");
    expect(visibilityChanges(layer, false)).toEqual([
      { id: "karta:parks:fill", value: "none" },
      { id: "karta:parks:line", value: "none" },
    ]);
    expect(visibilityChanges(layer, true)[0]?.value).toBe("visible");
  });
});

describe("fetchMapStyle", () => {
  const respond = (status: number, body?: unknown) =>
    (async () =>
      new Response(body === undefined ? null : JSON.stringify(body), {
        status,
      })) as unknown as typeof fetch;

  it("answers unavailable for 401, 403 and 404", async () => {
    for (const status of [401, 403, 404]) {
      expect(await fetchMapStyle("city", undefined, respond(status))).toEqual({
        kind: "unavailable",
      });
    }
  });

  it("answers failed for other errors and bad documents", async () => {
    expect((await fetchMapStyle("city", undefined, respond(500))).kind).toBe("failed");
    expect((await fetchMapStyle("city", undefined, respond(200, { nope: 1 }))).kind).toBe("failed");
  });
});
