import {
  basemapColors,
  basemapGroup,
  picturePaint,
  placeBelow,
  readColor,
  sceneStyle,
  styleBasemap,
} from "@karta/job-types/map-scene";
import { describe, expect, it } from "vitest";

const of = (type: string, sourceLayer?: string, id = "x", layout = {}) => ({
  id,
  type,
  "source-layer": sourceLayer,
  layout,
});

describe("a basemap's groups (D-205)", () => {
  it("knows the layers of the usual tile schemas", () => {
    expect(basemapGroup(of("background"))).toBe("land");
    expect(basemapGroup(of("fill", "landcover"))).toBe("land");
    expect(basemapGroup(of("line", "waterway", "waterway_tunnel"))).toBe("water");
    expect(basemapGroup(of("line", "transportation", "bridge_street"))).toBe("roads");
    expect(basemapGroup(of("fill-extrusion", "buildings"))).toBe("buildings");
    expect(basemapGroup(of("line", "admin"))).toBe("borders");
    expect(basemapGroup(of("symbol", "transportation_name", "x", { "text-field": "{name}" }))).toBe(
      "names",
    );
    // An arrow on a one-way road.
    expect(basemapGroup(of("symbol", "transportation", "x", { "icon-image": "a" }))).toBe("roads");
    expect(basemapGroup(of("fill", "something", "water-fill"))).toBe("water");
    expect(basemapGroup(of("fill", "something", "x"))).toBeNull();
  });

  it("finds the names above the last shape, and the first building", () => {
    const layers = [
      of("background"),
      of("symbol", "transportation"),
      of("fill", "building"),
      of("line", "boundary"),
      of("symbol", "place"),
    ];
    expect(placeBelow(layers, "names")).toBe(4);
    expect(placeBelow(layers, "buildings")).toBe(2);
    expect(placeBelow(layers, null)).toBe(5);
    const picture = [of("raster")];
    expect(placeBelow(picture, "buildings")).toBe(1);
    expect(placeBelow([], "names")).toBe(0);
  });
});

describe("a basemap's colours", () => {
  it("reads colours as styles write them, and nothing else", () => {
    expect(readColor("#fff")).toEqual({ h: 0, s: 0, l: 100, a: 1 });
    expect(readColor("rgba(255, 0, 0, 0.5)")).toEqual({ h: 0, s: 100, l: 50, a: 0.5 });
    expect(readColor("hsl(200deg 50% 40%)")).toMatchObject({ h: 200, s: 50, l: 40 });
    for (const text of ["wood", "", "#12", "rgb(a,b,c)", "motorway", "{name}"]) {
      expect(readColor(text)).toBeNull();
    }
  });

  it("keeps what is lighter lighter, in expressions and older functions too", () => {
    const casing = { ...of("line", "road"), paint: { "line-color": "#666666", "line-width": 2 } };
    const inner = {
      ...of("line", "road"),
      paint: { "line-color": ["match", ["get", "class"], "wood", "#ffffff", "#cccccc"] },
    };
    const old = {
      ...of("line", "road"),
      paint: {
        "line-color": {
          stops: [
            [5, "#cccccc"],
            [9, "#cccccc"],
          ],
        },
      },
    };
    const other = { ...of("fill", "water"), paint: { "fill-color": "#0000ff" } };
    const layers: { id: string; type: string; paint: Record<string, unknown> }[] = [
      casing,
      inner,
      old,
      other,
    ];
    const [a, b, c, d] = styleBasemap(layers, {
      groups: { roads: { color: "#cc3333" } },
    });
    expect(a?.paint).toEqual({ "line-color": "hsla(0, 60%, 22%, 1)", "line-width": 2 });
    expect(b?.paint["line-color"]).toEqual([
      "match",
      ["get", "class"],
      "wood",
      "hsla(0, 60%, 64%, 1)",
      "hsla(0, 60%, 50%, 1)",
    ]);
    expect(c?.paint["line-color"]).toMatchObject({
      stops: [
        [5, "hsla(0, 60%, 50%, 1)"],
        [9, "hsla(0, 60%, 50%, 1)"],
      ],
    });
    expect(d).toBe(other);
  });

  it("says which colour each group mostly has, for the editor's fields", () => {
    const dark = [
      { id: "ground", type: "background", paint: { "background-color": "rgb(12, 12, 12)" } },
      { id: "park", type: "fill", "source-layer": "park", paint: { "fill-color": "#203020" } },
      {
        id: "sea",
        type: "fill",
        "source-layer": "water",
        paint: { "fill-color": "hsl(240, 4%, 11%)" },
      },
      {
        id: "road",
        type: "line",
        "source-layer": "transportation",
        paint: { "line-color": ["interpolate", ["linear"], ["zoom"], 5, "#101010", 12, "#303030"] },
      },
      {
        id: "minor",
        type: "line",
        "source-layer": "transportation",
        paint: { "line-color": "#202020" },
      },
      { id: "photo", type: "raster" },
    ];
    expect(basemapColors(dark)).toEqual({ land: "#0c0c0c", water: "#1b1b1d", roads: "#202020" });
    expect(basemapColors([])).toEqual({});
  });

  it("keeps the ground when the land is hidden, and drops pictures under a new colour", () => {
    const layers = [
      { ...of("background"), paint: { "background-color": "#fff" } },
      of("raster"),
      of("fill", "park"),
    ];
    expect(
      styleBasemap(layers, { groups: { land: { hidden: true } } }).map((l) => l.layout),
    ).toEqual([{}, { visibility: "none" }, { visibility: "none" }]);
    const coloured = styleBasemap(layers, { groups: { land: { color: "#000000" } } });
    expect(coloured[1]?.layout).toEqual({ visibility: "none" });
  });

  it("changes a basemap of pictures as a whole", () => {
    expect(picturePaint({ brightness: -40, saturation: -100, hue: 0 })).toEqual({
      "raster-brightness-max": 0.6,
      "raster-saturation": -1,
    });
    const [layer] = styleBasemap([of("raster")], { picture: { contrast: 20 } });
    expect(layer).toMatchObject({ paint: { "raster-contrast": 0.2 } });
  });
});

describe("a map's scene", () => {
  it("sets only what the map says", () => {
    expect(sceneStyle(undefined)).toEqual({});
    expect(sceneStyle({ globe: false })).toEqual({ projection: { type: "mercator" } });
    expect(sceneStyle({ light: { height: 90, direction: 45, strength: 100 } }).light).toMatchObject(
      { position: [1.15, 45, 0], intensity: 1 },
    );
  });
});
