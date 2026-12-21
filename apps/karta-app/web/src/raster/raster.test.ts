import { describe, expect, it } from "vitest";
import type { RasterInspection } from "../api/types.ts";
import {
  decodeValue,
  demSourceFields,
  describeSettings,
  draftFrom,
  formatValue,
  reprocessSettings,
  tilePixelAt,
  tileUrl,
  tileZoomFor,
} from "./raster.ts";

/** The encoding the worker writes for a band from 0 to 3000 (contract "Shared names"). */
const MIN = 0;
const MAX = 3000;
const SCALE = (MAX - MIN) / (2 ** 24 - 2);
const ENCODING = { scale: SCALE, offset: MIN - SCALE };

const encode = (value: number): [number, number, number] => {
  const code = Math.round((value - ENCODING.offset) / ENCODING.scale);
  return [Math.floor(code / 65536), Math.floor(code / 256) % 256, code % 256];
};

describe("decodeValue", () => {
  it("decodes R·65536 + G·256 + B with the scale and offset", () => {
    expect(decodeValue([0, 0, 1], ENCODING)).toBeCloseTo(MIN, 9);
    expect(decodeValue([255, 255, 255], ENCODING)).toBeCloseTo(MAX, 6);
    expect(decodeValue(encode(1234.5), ENCODING)).toBeCloseTo(1234.5, 3);
    expect(decodeValue([1, 2, 3], { scale: 0.5, offset: -10 })).toBe((65536 + 512 + 3) * 0.5 - 10);
  });

  it("gives null for code 0, nodata", () => {
    expect(decodeValue([0, 0, 0], ENCODING)).toBeNull();
    expect(decodeValue([0, 0, 0], { scale: 1, offset: 100 })).toBeNull();
  });

  it("matches MapLibre's custom encoding fields", () => {
    const fields = demSourceFields({ scale: 0.5, offset: -10 });
    expect(fields).toEqual({
      encoding: "custom",
      redFactor: 32768,
      greenFactor: 128,
      blueFactor: 0.5,
      baseShift: 10,
    });
    const [r, g, b] = [1, 2, 3];
    expect(
      r * fields.redFactor + g * fields.greenFactor + b * fields.blueFactor - fields.baseShift,
    ).toBe(decodeValue([r, g, b], { scale: 0.5, offset: -10 }));
  });

  it("formats as an approximation", () => {
    expect(formatValue(1234.56789)).toBe(`≈ ${(1234.57).toLocaleString()}`);
  });
});

describe("tiles", () => {
  it("finds the tile and pixel under a point", () => {
    expect(tilePixelAt(0, 0, 0)).toEqual({ z: 0, x: 0, y: 0, px: 128, py: 128 });
    expect(tilePixelAt(-180, 85, 1)).toMatchObject({ x: 0, y: 0, px: 0 });
    expect(tilePixelAt(179.9999, -85, 2)).toMatchObject({ x: 3, y: 3, px: 255 });
    expect(tilePixelAt(0, 89, 3)).toBeNull();
  });

  it("uses MapLibre's raster tile zoom, within the source's zooms", () => {
    expect(tileZoomFor(10.2, 0, 22)).toBe(11);
    expect(tileZoomFor(10.6, 0, 22)).toBe(12);
    expect(tileZoomFor(18, 3, 14)).toBe(14);
    expect(tileZoomFor(0, 3, 14)).toBe(3);
  });

  it("fills a tile template", () => {
    expect(tileUrl("https://x/pub/layers/dem/tiles/{z}/{x}/{y}", { z: 3, x: 4, y: 5 })).toBe(
      "https://x/pub/layers/dem/tiles/3/4/5",
    );
  });
});

const band = (index: number, type = "Byte", extra = {}) => ({
  index,
  type,
  nodata: null,
  min: 0,
  max: 255,
  mean: 100,
  colorInterpretation: null,
  hasColorTable: false,
  ...extra,
});

const inspection = (bands: RasterInspection["bands"]): RasterInspection => ({
  driver: "GTiff",
  width: 100,
  height: 100,
  bands,
  crs: "EPSG:32748",
  resolution: [10, -10],
  extent4326: [106, -7, 107, -6],
});

describe("reprocessSettings", () => {
  const four = inspection([
    band(1, "UInt16"),
    band(2, "UInt16"),
    band(3, "UInt16"),
    band(4, "UInt16"),
  ]);

  it("sends only the fields of the chosen kind", () => {
    expect(
      reprocessSettings(
        { ...draftFrom(null), kind: "imagery" },
        inspection([band(1), band(2), band(3)]),
      ),
    ).toEqual({
      settings: { kind: "imagery" },
    });
    expect(
      reprocessSettings(
        { ...draftFrom(null), kind: "data", band: "2", elevation: true, nodata: "-9999" },
        four,
      ),
    ).toEqual({ settings: { kind: "data", band: 2, elevation: true, nodata: -9999 } });
    // Categories send categorical and never elevation with it.
    expect(
      reprocessSettings(
        { ...draftFrom(null), kind: "data", band: "1", elevation: true, categorical: true },
        four,
      ),
    ).toEqual({ settings: { kind: "data", band: 1, elevation: false, categorical: true } });
    expect(draftFrom({ kind: "data", band: 1, categorical: true }).categorical).toBe(true);
    expect(
      reprocessSettings(
        { ...draftFrom(null), kind: "multiband", bands: ["4", "3", "2"], stretch: "minmax" },
        four,
      ),
    ).toEqual({ settings: { kind: "multiband", bands: [4, 3, 2], stretch: "minmax" } });
  });

  it("checks bands against the inspection", () => {
    expect(reprocessSettings({ ...draftFrom(null), kind: "data", band: "5" }, four)).toEqual({
      errors: { band: "Choose a band from 1 to 4." },
    });
    expect(
      reprocessSettings({ ...draftFrom(null), kind: "multiband", bands: ["1", "2", "9"] }, four),
    ).toEqual({ errors: { bands: "Choose a band from 1 to 4." } });
    expect(
      reprocessSettings(
        { ...draftFrom(null), kind: "data", band: "1" },
        inspection([band(1, "CFloat32")]),
      ),
    ).toEqual({ errors: { band: "This band does not hold plain numbers." } });
  });

  it("refuses imagery from one band without a colour table, and a bad nodata", () => {
    expect(
      reprocessSettings({ ...draftFrom(null), kind: "imagery" }, inspection([band(1, "Float32")])),
    ).toMatchObject({
      errors: { kind: expect.stringContaining("Imagery needs") },
    });
    expect(
      reprocessSettings(
        { ...draftFrom(null), kind: "imagery" },
        inspection([band(1, "Byte", { hasColorTable: true })]),
      ),
    ).toEqual({ settings: { kind: "imagery" } });
    expect(reprocessSettings({ ...draftFrom(null), kind: "imagery", nodata: "abc" }, four)).toEqual(
      {
        errors: { nodata: "Enter a number, or leave it empty." },
      },
    );
  });

  it("starts from the current settings and describes them", () => {
    const settings = {
      kind: "multiband" as const,
      bands: [4, 3, 2] as [number, number, number],
      stretch: "minmax" as const,
      nodata: 0,
    };
    expect(draftFrom(settings)).toMatchObject({
      kind: "multiband",
      bands: ["4", "3", "2"],
      nodata: "0",
    });
    expect(describeSettings(settings)).toBe("Multiband, bands 4, 3, 2, min/max stretch, nodata 0");
    expect(describeSettings({ kind: "data", band: 1, elevation: true })).toBe(
      "Data, band 1, elevation",
    );
    expect(describeSettings({ kind: "data", band: 1, categorical: true })).toBe(
      "Data, band 1, categories",
    );
  });
});

describe("raster processing jobs", () => {
  it("are named and show their step", async () => {
    const { jobTypeLabel } = await import("../activity/shared.tsx");
    const { rasterStep } = await import("../activity/JobDetailPage.tsx");
    expect(jobTypeLabel("raster_build")).toBe("Raster processing");
    expect(rasterStep(0)).toBe("Inspecting the raster");
    expect(rasterStep(0.05)).toBe("Writing the Cloud-Optimized GeoTIFF");
    expect(rasterStep(0.4)).toBe("Making the tiles");
    expect(rasterStep(0.85)).toBe("Uploading the files");
  });
});
