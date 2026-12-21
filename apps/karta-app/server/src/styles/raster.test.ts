/**
 * Raster styles (D-095, D-104): validation of imagery and data raster
 * styles, the data starting styles, and opacity on colour relief and
 * hillshade. Also the reprocess settings check (D-103).
 */
import { describe, expect, it } from "vitest";
import { rasterSettingsProblems } from "../registry/raster.js";
import {
  demStartingStyle,
  rasterStartingStyle,
  startingStyleFor,
} from "../registry/starting-styles.js";
import { applyOpacity } from "./opacity.js";
import { validateLayerStyle } from "./validate.js";

const base = {
  slug: "dem",
  kind: "raster" as const,
  sprites: [],
  glyphs: "https://app.example.test/pub/fonts/{fontstack}/{range}.pbf",
};
const problems = (spec: unknown, tileEncoding: "image" | "dem") => {
  const r = validateLayerStyle(spec, { ...base, tileEncoding });
  return r.ok ? [] : r.problems;
};

const RELIEF = {
  id: "relief",
  type: "color-relief",
  paint: {
    "color-relief-color": [
      "interpolate",
      ["exponential", 1.5],
      ["elevation"],
      0,
      "#00f",
      20,
      "#f00",
    ],
    "color-relief-opacity": 0.9,
  },
};
const HILLSHADE = {
  id: "hillshade",
  type: "hillshade",
  paint: {
    "hillshade-exaggeration": 0.6,
    "hillshade-illumination-direction": 315,
    "hillshade-shadow-color": "#222",
    "hillshade-highlight-color": "#fff",
  },
  layout: { visibility: "visible" },
};

describe("data raster styles (D-104)", () => {
  it("accepts colour relief and hillshade, and the data starting styles", () => {
    expect(problems({ layers: [RELIEF, HILLSHADE] }, "dem")).toEqual([]);
    // The panel keeps its editor model in metadata, on the style and its layers.
    const withMetadata = {
      layers: [{ ...RELIEF, metadata: { "karta:editor": { ramp: "viridis" } } }],
      metadata: { "karta:editor": { mode: "continuous" } },
    };
    expect(problems(withMetadata, "dem")).toEqual([]);
    const stepped = {
      layers: [
        { ...RELIEF, paint: { "color-relief-color": ["step", ["elevation"], "#00f", 10, "#f00"] } },
      ],
    };
    expect(problems(stepped, "dem").join("\n")).toMatch(/use "interpolate"/);
    expect(problems(demStartingStyle({ elevation: false }), "dem")).toEqual([]);
    expect(problems(demStartingStyle({ elevation: true }), "dem")).toEqual([]);
    const mapped = demStartingStyle({
      elevation: true,
      range: { min: 10, max: 2010 },
      offset: 9.9,
    });
    expect(problems(mapped, "dem")).toEqual([]);
  });

  it("refuses other layer types, foreign paint and ramps without elevation", () => {
    expect(problems({ layers: [{ id: "r", type: "raster" }] }, "dem")[0]).toMatch(
      /layers\[0\]\.type: a data raster's style has only "color-relief" and "hillshade"/,
    );
    expect(problems({ layers: [{ id: "f", type: "fill" }] }, "dem")[0]).toMatch(
      /layers\[0\]\.type/,
    );
    expect(
      problems({ layers: [{ ...RELIEF, paint: { ...RELIEF.paint, "raster-opacity": 1 } }] }, "dem"),
    ).toContain("layers[0].paint.raster-opacity: not allowed here.");
    const noElevation = {
      ...RELIEF,
      paint: { "color-relief-color": ["interpolate", ["linear"], ["zoom"], 0, "#000", 5, "#fff"] },
    };
    expect(problems({ layers: [noElevation] }, "dem").join("\n")).toMatch(/\["elevation"\]/);
    expect(
      problems({ layers: [{ ...HILLSHADE, layout: { "line-cap": "round" } }] }, "dem"),
    ).toContain("layers[0].layout.line-cap: not allowed here.");
    // MapLibre's own checks still run: exaggeration is 0..1.
    expect(
      problems({ layers: [{ ...HILLSHADE, paint: { "hillshade-exaggeration": 3 } }] }, "dem"),
    ).not.toEqual([]);
  });

  it("keeps imagery to raster layers", () => {
    expect(problems(rasterStartingStyle(), "image")).toEqual([]);
    expect(problems({ layers: [RELIEF] }, "image")[0]).toMatch(/only "raster" layers/);
  });
});

describe("data starting styles (D-104)", () => {
  it("maps the fractions to the band's range, with a transparent nodata stop", () => {
    const spec = demStartingStyle({ elevation: false, range: { min: 0, max: 200 }, offset: -0.5 });
    const color = (spec.layers[0]?.paint as Record<string, unknown> | undefined)?.[
      "color-relief-color"
    ];
    expect(color).toEqual([
      "interpolate",
      ["linear"],
      ["elevation"],
      -0.5,
      "rgba(0,0,0,0)",
      0,
      "#440154",
      50,
      "#3b528b",
      100,
      "#21918c",
      150,
      "#5ec962",
      200,
      "#fde725",
    ]);
  });

  it("adds a hillshade for elevation, and is picked for a dem build", () => {
    expect(demStartingStyle({ elevation: true }).layers.map((l) => l.type)).toEqual([
      "color-relief",
      "hillshade",
    ]);
    const spec = startingStyleFor({
      kind: "raster",
      geometryType: null,
      build: { tileEncoding: "dem", encoding: { offset: 99 } },
      raster: { settings: { kind: "data", elevation: true }, statistics: { min: 100, max: 300 } },
    });
    expect(spec.layers.map((l) => l.type)).toEqual(["color-relief", "hillshade"]);
    const color = (spec.layers[0]?.paint as Record<string, unknown> | undefined)?.[
      "color-relief-color"
    ];
    expect((color as unknown[]).slice(3, 7)).toEqual([99, "rgba(0,0,0,0)", 100, "#2e6b3a"]);
    expect(
      startingStyleFor({ kind: "raster", geometryType: null, build: { tileEncoding: "image" } }),
    ).toEqual(rasterStartingStyle());
  });
});

describe("opacity on data rasters", () => {
  it("multiplies colour relief and leaves hillshade as it is", () => {
    expect(applyOpacity(RELIEF, 0.5).paint).toMatchObject({ "color-relief-opacity": 0.45 });
    expect(applyOpacity({ id: "h", type: "hillshade" }, 0.5)).toEqual({
      id: "h",
      type: "hillshade",
    });
    expect(applyOpacity(HILLSHADE, 0.5)).toEqual(HILLSHADE);
  });
});

describe("rasterSettingsProblems (D-103)", () => {
  const raster = {
    inspection: {
      bands: [
        { index: 1, type: "UInt16", hasColorTable: false },
        { index: 2, type: "UInt16", hasColorTable: false },
        { index: 3, type: "CFloat32", hasColorTable: false },
        { index: 4, type: "UInt16", hasColorTable: false },
      ],
    },
  };

  it("accepts settings that fit the bands", () => {
    expect(rasterSettingsProblems({ kind: "data", band: 2, elevation: true }, raster)).toEqual([]);
    expect(
      rasterSettingsProblems({ kind: "multiband", bands: [4, 2, 1], stretch: "percent" }, raster),
    ).toEqual([]);
    expect(rasterSettingsProblems({ kind: "imagery", nodata: 0 }, raster)).toEqual([]);
    expect(rasterSettingsProblems({ kind: "data", band: 1, categorical: true }, raster)).toEqual(
      [],
    );
  });

  it("keeps categories to data rasters that are not elevation", () => {
    expect(
      rasterSettingsProblems({ kind: "data", elevation: true, categorical: true }, raster)[0],
    ).toMatch(/both elevation and categories/);
    expect(rasterSettingsProblems({ kind: "imagery", categorical: true }, raster)[0]).toMatch(
      /^categorical:/,
    );
  });

  it("refuses bands out of range, a non-numeric data band and options of another kind", () => {
    expect(rasterSettingsProblems({ kind: "data", band: 5 }, raster)[0]).toMatch(/has 4 bands/);
    expect(rasterSettingsProblems({ kind: "data", band: 3 }, raster)[0]).toMatch(/numeric band/);
    expect(rasterSettingsProblems({ kind: "multiband", bands: [1, 2, 9] }, raster)[0]).toMatch(
      /got 9/,
    );
    expect(rasterSettingsProblems({ kind: "multiband" }, raster)[0]).toMatch(/three bands/);
    expect(rasterSettingsProblems({ kind: "imagery", band: 1 }, raster)[0]).toMatch(/^band:/);
    expect(rasterSettingsProblems({ kind: "data", stretch: "minmax" }, raster)[0]).toMatch(
      /^stretch:/,
    );
  });

  it("needs three bands or a palette for imagery, and an inspection", () => {
    const grey = { inspection: { bands: [{ index: 1, type: "Byte", hasColorTable: false }] } };
    const palette = { inspection: { bands: [{ index: 1, type: "Byte", hasColorTable: true }] } };
    expect(rasterSettingsProblems({ kind: "imagery" }, grey)[0]).toMatch(/^kind:/);
    expect(rasterSettingsProblems({ kind: "imagery" }, palette)).toEqual([]);
    expect(rasterSettingsProblems({ kind: "data" }, null)[0]).toMatch(/no inspection/);
  });
});
