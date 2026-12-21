import { describe, expect, it } from "vitest";
import elevationStyle from "../../../../../packages/schemas/styles/raster-elevation.json";
import type { StyleSpec } from "../api/types.ts";
import { applyOpacity } from "../maps/opacity.ts";
import { previewLayers } from "./preview.ts";
import {
  hillshadePaint,
  legendGradient,
  presetStops,
  RAMP_PRESETS,
  type ReliefContext,
  type ReliefModel,
  readExpression,
  readRelief,
  reliefExpression,
  setHillshade,
  setHillshadePaint,
  TRANSPARENT,
  writeRelief,
} from "./relief.ts";

const SCALE = 1000 / (2 ** 24 - 2);
const CONTEXT: ReliefContext = { min: 0, max: 1000, encoding: { scale: SCALE, offset: -SCALE } };
const NO_NODATA: ReliefContext = { ...CONTEXT, encoding: null };

const spec = (): StyleSpec => ({
  layers: [{ id: "relief", type: "color-relief", paint: { "color-relief-opacity": 1 } }],
});

describe("ramp presets", () => {
  it("spreads a preset's colours over the range", () => {
    const viridis = RAMP_PRESETS.find((preset) => preset.id === "viridis")?.colors ?? [];
    expect(presetStops(viridis, "continuous", 0, 1000)).toEqual([
      { value: 0, color: "#440154" },
      { value: 250, color: "#3b528b" },
      { value: 500, color: "#21918c" },
      { value: 750, color: "#5ec962" },
      { value: 1000, color: "#fde725" },
    ]);
    // Classes split the range in equal parts, each stop at its part's start.
    expect(presetStops(viridis, "classes", 0, 1000).map((stop) => stop.value)).toEqual([
      0, 200, 400, 600, 800,
    ]);
  });

  it("offers the six presets", () => {
    expect(RAMP_PRESETS.map((preset) => preset.id)).toEqual([
      "viridis",
      "magma",
      "terrain",
      "blues",
      "red-blue",
      "greys",
    ]);
  });
});

describe("reliefExpression", () => {
  const stops = [
    { value: 500, color: "#00ff00" },
    { value: 0, color: "#0000ff" },
    { value: 1000, color: "#ff0000" },
  ];

  it("interpolates over elevation, stops sorted", () => {
    const model: ReliefModel = { mode: "continuous", stops, nodataTransparent: false };
    expect(reliefExpression(model, NO_NODATA)).toEqual([
      "interpolate",
      ["linear"],
      ["elevation"],
      0,
      "#0000ff",
      500,
      "#00ff00",
      1000,
      "#ff0000",
    ]);
  });

  it("writes classes as an interpolate with an edge just below each class", () => {
    const model: ReliefModel = { mode: "classes", stops, nodataTransparent: false };
    const expression = reliefExpression(model, NO_NODATA) as unknown[];
    expect(expression.slice(0, 3)).toEqual(["interpolate", ["linear"], ["elevation"]]);
    const pairs = expression.slice(3);
    expect(pairs).toHaveLength(10);
    const [v0, c0, e1, ce1, v1, c1, e2, ce2, v2, c2] = pairs as [
      number,
      string,
      number,
      string,
      number,
      string,
      number,
      string,
      number,
      string,
    ];
    expect([v0, c0, v1, c1, v2, c2]).toEqual([0, "#0000ff", 500, "#00ff00", 1000, "#ff0000"]);
    // Below 500 the colour stays the first class's, up to a hair below 500.
    expect(ce1).toBe("#0000ff");
    expect(e1).toBeLessThan(500);
    expect(e1).toBeGreaterThan(499.9);
    expect(ce2).toBe("#00ff00");
    expect(e2).toBeLessThan(1000);
    expect(e2).toBeGreaterThan(999.9);
    // Never a `step`: MapLibre's colour relief draws nothing with one.
    expect(expression).not.toContain("step");
  });

  it("makes nodata transparent: a stop at the offset, the ramp from the minimum", () => {
    const model: ReliefModel = {
      mode: "continuous",
      stops: [
        { value: 200, color: "#000000" },
        { value: 1000, color: "#ffffff" },
      ],
      nodataTransparent: true,
    };
    expect(reliefExpression(model, CONTEXT)).toEqual([
      "interpolate",
      ["linear"],
      ["elevation"],
      -SCALE,
      TRANSPARENT,
      Number((-SCALE / 2).toPrecision(12)),
      TRANSPARENT,
      0,
      "#000000",
      200,
      "#000000",
      1000,
      "#ffffff",
    ]);
    // Stops below the minimum fold into the colour at the minimum.
    const below: ReliefModel = {
      ...model,
      stops: [
        { value: -1000, color: "#000000" },
        { value: 1000, color: "#ffffff" },
      ],
    };
    expect((reliefExpression(below, CONTEXT) as unknown[]).slice(3)).toEqual([
      -SCALE,
      TRANSPARENT,
      Number((-SCALE / 2).toPrecision(12)),
      TRANSPARENT,
      0,
      "#808080",
      1000,
      "#ffffff",
    ]);
  });

  it("needs a stop", () => {
    expect(
      reliefExpression({ mode: "continuous", stops: [], nodataTransparent: true }, CONTEXT),
    ).toBeNull();
  });
});

describe("readRelief and writeRelief", () => {
  it("reads the starting elevation style as written by the worker", () => {
    const layers = (elevationStyle as StyleSpec).layers.map((layer) => ({ ...layer }));
    const relief = layers[0] as unknown as { paint: Record<string, unknown> };
    // The worker maps the fractions to values and adds two nodata stops.
    const fractions = (relief.paint["color-relief-color"] as unknown[]).slice(3);
    const mapped: unknown[] = [-SCALE, "rgba(0,0,0,0)", -SCALE / 2, "rgba(0,0,0,0)"];
    for (let i = 0; i < fractions.length; i += 2) {
      mapped.push((fractions[i] as number) * 1000, fractions[i + 1]);
    }
    relief.paint = {
      ...relief.paint,
      "color-relief-color": ["interpolate", ["linear"], ["elevation"], ...mapped],
    };
    const model = readRelief({ layers } as StyleSpec, CONTEXT);
    expect(model?.mode).toBe("continuous");
    expect(model?.nodataTransparent).toBe(true);
    expect(model?.stops[0]).toEqual({ value: 0, color: "#2e6b3a" });
    expect(model?.stops).toHaveLength(6);
  });

  it("keeps classes in the metadata, and drops them once the JSON was changed", () => {
    const model: ReliefModel = {
      mode: "classes",
      stops: [
        { value: 0, color: "#0000ff" },
        { value: 500, color: "#ff0000" },
      ],
      nodataTransparent: true,
    };
    const written = writeRelief(spec(), model, CONTEXT);
    expect(written.metadata?.["karta:editor"]).toEqual({ type: "relief", ...model });
    expect(readRelief(written, CONTEXT)).toEqual(model);

    const edited: StyleSpec = {
      ...written,
      layers: [
        {
          id: "relief",
          type: "color-relief",
          paint: {
            "color-relief-color": [
              "interpolate",
              ["linear"],
              ["elevation"],
              0,
              "#000000",
              10,
              "#ffffff",
            ],
          },
        },
      ],
    };
    expect(readRelief(edited, CONTEXT)).toEqual({
      mode: "continuous",
      stops: [
        { value: 0, color: "#000000" },
        { value: 10, color: "#ffffff" },
      ],
      nodataTransparent: false,
    });
  });

  it("does not read other expressions", () => {
    expect(readExpression(["step", ["elevation"], "#000", 10, "#fff"])).toBeNull();
    expect(readExpression(["interpolate", ["linear"], ["zoom"], 0, "#000", 10, "#fff"])).toBeNull();
  });

  it("draws the legend over the range", () => {
    const model: ReliefModel = {
      mode: "continuous",
      stops: [
        { value: 0, color: "#000000" },
        { value: 500, color: "#ffffff" },
      ],
      nodataTransparent: false,
    };
    expect(legendGradient(model, NO_NODATA)).toBe(
      "linear-gradient(to right, #000000 0%, #ffffff 50%)",
    );
  });
});

describe("hillshade", () => {
  it("turns on above the relief, takes its settings, and turns off", () => {
    const on = setHillshade(spec(), true);
    expect(on.layers.map((layer) => layer.type)).toEqual(["color-relief", "hillshade"]);
    expect(hillshadePaint(on)).toEqual({ "hillshade-exaggeration": 0.5 });
    const set = setHillshadePaint(
      setHillshadePaint(
        setHillshadePaint(on, "hillshade-illumination-direction", 90),
        "hillshade-shadow-color",
        "#112233",
      ),
      "hillshade-highlight-color",
      "#fefefe",
    );
    expect(hillshadePaint(set)).toEqual({
      "hillshade-exaggeration": 0.5,
      "hillshade-illumination-direction": 90,
      "hillshade-shadow-color": "#112233",
      "hillshade-highlight-color": "#fefefe",
    });
    expect(setHillshade(set, false).layers.map((layer) => layer.type)).toEqual(["color-relief"]);
    expect(hillshadePaint(spec())).toBeNull();
  });
});

describe("data rasters in maps", () => {
  it("reads the layer's source without a source-layer", () => {
    const layers = previewLayers("dem", setHillshade(spec(), true).layers);
    expect(layers).toEqual([
      expect.objectContaining({ id: "karta:dem:relief", source: "karta:dem" }),
      expect.objectContaining({ id: "karta:dem:hillshade", source: "karta:dem" }),
    ]);
    expect(layers.some((layer) => "source-layer" in layer)).toBe(false);
  });

  it("multiplies the colour relief's opacity and leaves the hillshade", () => {
    const [relief, hillshade] = setHillshade(spec(), true).layers;
    expect(applyOpacity(relief as never, 0.5).paint).toEqual({ "color-relief-opacity": 0.5 });
    expect(applyOpacity(hillshade as never, 0.5)).toBe(hillshade);
  });
});
