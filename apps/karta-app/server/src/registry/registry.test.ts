import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type StyleSpecification, validateStyleMin } from "@maplibre/maplibre-gl-style-spec";
import { describe, expect, it } from "vitest";
import { layerFiles, nextFreeSlug, slugify } from "./layers.js";
import { startingStyle, styleFamily } from "./starting-styles.js";

describe("slugs", () => {
  it("makes URL-safe slugs from table names and titles", () => {
    expect(slugify("Country_Borders")).toBe("country-borders");
    expect(slugify("Jalan Raya — Jakarta")).toBe("jalan-raya-jakarta");
    expect(slugify("Ñandú café")).toBe("nandu-cafe");
    expect(slugify("___")).toBe("layer");
    expect(slugify("a".repeat(80))).toHaveLength(60);
    expect(slugify("The past month's strongest earthquakes, and how deep they began")).toBe(
      "the-past-month-s-strongest-earthquakes-and-how-deep-they",
    );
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

describe("layerFiles (D-116)", () => {
  const at = (day: number) => new Date(Date.UTC(2026, 0, day));
  const row = (
    n: number,
    type: string,
    uploadId: string | null,
    payload: Record<string, unknown>,
  ) => ({
    jobId: `j${n}`,
    type,
    payload,
    finishedAt: at(n),
    uploadId,
    filename: uploadId ? `${uploadId}.tif` : null,
    size: uploadId ? 1 : null,
  });

  it("names each action from the job before it, and marks the current file", () => {
    const rows = [
      row(4, "raster_build", "u2", { upload_id: "u2", layer_id: "L" }),
      row(3, "raster_build", "u1", { upload_id: "u1", layer_id: "L", settings: {} }),
      row(2, "raster_build", "u1", { upload_id: "u1", layer_id: "L" }),
      row(1, "raster_build", "u1", { upload_id: "u1" }),
    ];
    expect(layerFiles(rows, "u1").map((f) => [f.jobId, f.action, f.current])).toEqual([
      ["j4", "replace", false],
      ["j3", "reprocess", true],
      ["j2", "reprocess", false],
      ["j1", "load", false],
    ]);
    // A vector load with a layer is always a replace, even of the same file.
    const vector = [
      row(2, "vector_ingest", "u1", { upload_id: "u1", layer_id: "L" }),
      row(1, "vector_ingest", "u1", { upload_id: "u1" }),
    ];
    expect(layerFiles(vector, null).map((f) => [f.action, f.current])).toEqual([
      ["replace", false],
      ["load", false],
    ]);
  });

  it("uses the row past the limit only as the job before, and guesses without one", () => {
    const rows = [
      row(3, "raster_build", "u1", { upload_id: "u1", layer_id: "L" }),
      row(2, "raster_build", "u1", { upload_id: "u1", layer_id: "L" }),
      row(1, "raster_build", "u0", { upload_id: "u0" }),
    ];
    expect(layerFiles(rows, "u1", 2).map((f) => [f.jobId, f.action])).toEqual([
      ["j3", "reprocess"],
      ["j2", "replace"],
    ]);
    // The oldest entry, with nothing before it: a reprocess carries settings.
    const alone = [row(1, "raster_build", "u1", { upload_id: "u1", layer_id: "L", settings: {} })];
    expect(layerFiles(alone, "u1")[0]?.action).toBe("reprocess");
    const replaced = [row(1, "raster_build", "u1", { upload_id: "u1", layer_id: "L" })];
    expect(layerFiles(replaced, "u1")[0]?.action).toBe("replace");
  });
});
