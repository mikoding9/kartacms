import { describe, expect, it } from "vitest";
import {
  fetchMapStyle,
  fitTarget,
  kartaBounds,
  layerLegend,
  layerList,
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
    legend: { title: "Green", labels: { other: 1 } },
    fields: [{ name: "name", kind: "text", label: "Name" }, { name: "x" }, "y"],
  },
  { layerId: "l2", slug: "roads", title: "", styleLayerIds: ["karta:roads:a"], visible: false },
  { slug: 3 },
];

describe("layerLegend (D-160)", () => {
  const ramp = [0, "red", 9, "red", 10, "blue"];
  const legendOf = (meta: object, layer: object, source: object = {}) => {
    const id = "karta:dem:relief";
    const style = {
      sources: { "karta:dem": { type: "raster-dem", ...source } },
      layers: [{ id, type: "color-relief", source: "karta:dem", ...layer }],
      metadata: { "karta:layers": [{ slug: "dem", styleLayerIds: [id], ...meta }] },
    } as never;
    const [layerMeta] = readViewerMeta(style).layers;
    return layerMeta ? layerLegend(style, layerMeta) : null;
  };
  const paint = {
    "color-relief-color": ["interpolate", ["linear"], ["elevation"], ...ramp],
  };

  it("tells classes from a ramp by the source's encoding", () => {
    expect(legendOf({}, { paint }, { blueFactor: 1 })?.blocks[0]?.kind).toBe("rows");
    expect(legendOf({}, { paint }, { blueFactor: 0.1 })?.blocks[0]?.kind).toBe("gradient");
    expect(legendOf({}, { paint })?.blocks[0]?.kind).toBe("gradient");
  });

  it("has none for a visible layer that draws nothing, but does for one switched off", () => {
    const layout = { visibility: "none" };
    expect(legendOf({ visible: true }, { paint, layout })).toBeNull();
    expect(legendOf({ visible: false }, { paint, layout })).not.toBeNull();
  });
});

describe("layer list (D-174)", () => {
  it("puts the layers of a group under its heading, top first", () => {
    const layer = (slug: string, group?: unknown) => ({ slug, styleLayerIds: [], group });
    const meta = readViewerMeta({
      metadata: {
        "karta:layers": [layer("a", "g1"), layer("b", "g1"), layer("c"), layer("d", "gone")],
        "karta:groups": [{ id: "g1", title: "Base", folded: true }, { id: 2 }, null],
      },
    });
    expect(meta.groups).toEqual([{ id: "g1", title: "Base", folded: true }]);
    expect(
      layerList(meta).map((entry) =>
        "layers" in entry
          ? [entry.group.title, ...entry.layers.map((item) => item.slug)]
          : entry.slug,
      ),
    ).toEqual(["d", "c", ["Base", "b", "a"]]);
  });
});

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
        legend: { title: "Green" },
        group: null,
        interaction: null,
        attachments: null,
      },
      {
        layerId: "l2",
        slug: "roads",
        title: "roads",
        styleLayerIds: ["karta:roads:a"],
        visible: false,
        fields: [],
        popupTitle: null,
        legend: null,
        group: null,
        attachments: null,
        interaction: null,
      },
    ]);
    expect(layerOfStyleLayer(meta.layers, "karta:parks:line")?.title).toBe("Parks");
  });

  it("reads where features have photos and files, and skips an unknown shape (D-186)", () => {
    const layer = (slug: string, attachments: unknown) => ({
      slug,
      styleLayerIds: [],
      attachments,
    });
    const meta = readViewerMeta({
      metadata: {
        "karta:layers": [
          layer("a", { data: "d1", idAttribute: "code", later: true }),
          layer("b", ["d1"]),
          layer("c", { data: 1 }),
        ],
      },
    });
    expect(meta.layers.map((item) => item.attachments)).toEqual([
      { data: "d1", idAttribute: "code" },
      null,
      null,
    ]);
  });

  it("copes with missing metadata", () => {
    expect(readViewerMeta({})).toEqual({
      filterFields: {},
      title: "Map",
      mapSlug: null,
      design: null,
      images: null,
      basemaps: [],
      basemap: null,
      description: null,
      note: null,
      layers: [],
      groups: [],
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

  it("leaves no refused answer open", async () => {
    let ended = false;
    const body = new ReadableStream({
      cancel: () => {
        ended = true;
      },
    });
    const fetchImpl = (async () => new Response(body, { status: 404 })) as unknown as typeof fetch;
    expect(await fetchMapStyle("city", undefined, fetchImpl)).toEqual({ kind: "unavailable" });
    expect(ended).toBe(true);
  });

  it("answers failed for other errors and bad documents", async () => {
    expect((await fetchMapStyle("city", undefined, respond(500))).kind).toBe("failed");
    expect((await fetchMapStyle("city", undefined, respond(200, { nope: 1 }))).kind).toBe("failed");
  });
});
