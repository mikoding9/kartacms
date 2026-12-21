import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type StyleSpecification, validateStyleMin } from "@maplibre/maplibre-gl-style-spec";
import { describe, expect, it } from "vitest";
import { nextFreeSlug, slugify } from "./layers.js";
import { startingStyle, styleFamily } from "./starting-styles.js";

describe("slugs", () => {
  it("makes URL-safe slugs from table names and titles", () => {
    expect(slugify("Country_Borders")).toBe("country-borders");
    expect(slugify("Jalan Raya — Jakarta")).toBe("jalan-raya-jakarta");
    expect(slugify("Ñandú café")).toBe("nandu-cafe");
    expect(slugify("___")).toBe("layer");
    expect(slugify("a".repeat(80))).toHaveLength(60);
  });

  it("picks the next free slug", () => {
    expect(nextFreeSlug("places", [])).toBe("places");
    expect(nextFreeSlug("places", ["places", "places-2"])).toBe("places-3");
  });
});

describe("starting styles (D-049)", () => {
  it("maps geometry types to a style family", () => {
    expect(styleFamily("Point")).toBe("point");
    expect(styleFamily("MultiPointZ")).toBe("point");
    expect(styleFamily("LineStringM")).toBe("line");
    expect(styleFamily("MultiPolygon")).toBe("polygon");
    expect(styleFamily("Geometry")).toBe("geometry");
    expect(styleFamily("GeometryCollection")).toBe("geometry");
  });

  const dir = fileURLToPath(new URL("../../../../../packages/schemas/styles/", import.meta.url));
  const files = readdirSync(dir).filter((f) => f.endsWith(".json"));

  it("has one file per family, and three for rasters", () => {
    expect(files.sort()).toEqual([
      "geometry.json",
      "line.json",
      "point.json",
      "polygon.json",
      "raster-data.json",
      "raster-elevation.json",
      "raster.json",
    ]);
  });

  it.each(["Point", "LineString", "Polygon", "Geometry"])(
    "gives %s a style that MapLibre accepts once a source is added",
    (type) => {
      const spec = startingStyle(type);
      const style = {
        version: 8,
        sources: { layer: { type: "vector", tiles: ["http://localhost/{z}/{x}/{y}"] } },
        layers: spec.layers.map((l) => ({ ...l, source: "layer", "source-layer": "default" })),
      } as unknown as StyleSpecification;
      expect(validateStyleMin(style)).toEqual([]);
    },
  );

  it("returns a copy each time", () => {
    const a = startingStyle("Point");
    a.layers.pop();
    expect(startingStyle("Point").layers).toHaveLength(1);
  });
});
