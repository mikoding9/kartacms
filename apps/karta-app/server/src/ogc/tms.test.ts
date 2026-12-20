import { describe, expect, it } from "vitest";
import { latToRow, lonToCol, tileMatrixSetLimits, validExtent, webMercatorQuad } from "./tms.js";

describe("webMercatorQuad", () => {
  const tms = webMercatorQuad();

  it("has the header of the official OGC definition", () => {
    const { tileMatrices, ...header } = tms;
    expect(header).toEqual({
      id: "WebMercatorQuad",
      title: "Google Maps Compatible for the World",
      uri: "http://www.opengis.net/def/tilematrixset/OGC/1.0/WebMercatorQuad",
      crs: "http://www.opengis.net/def/crs/EPSG/0/3857",
      orderedAxes: ["X", "Y"],
      wellKnownScaleSet: "http://www.opengis.net/def/wkss/OGC/1.0/GoogleMapsCompatible",
    });
    expect(tileMatrices).toHaveLength(25);
  });

  it("matches tile matrices of the official example byte for byte", () => {
    // Copied from the official WebMercatorQuad.json (TMS 2.0 examples).
    expect(tms.tileMatrices[0]).toEqual({
      id: "0",
      scaleDenominator: 559082264.028717,
      cellSize: 156543.033928041,
      pointOfOrigin: [-20037508.3427892, 20037508.3427892],
      tileWidth: 256,
      tileHeight: 256,
      matrixWidth: 1,
      matrixHeight: 1,
    });
    expect(tms.tileMatrices[1]).toMatchObject({
      scaleDenominator: 279541132.014358,
      cellSize: 78271.5169640204,
      matrixWidth: 2,
    });
    expect(tms.tileMatrices[12]).toMatchObject({
      scaleDenominator: 136494.693366386,
      cellSize: 38.2185141425881,
      matrixWidth: 4096,
    });
    expect(tms.tileMatrices[24]).toEqual({
      id: "24",
      scaleDenominator: 33.3238997476528,
      cellSize: 0.0093306919293428,
      pointOfOrigin: [-20037508.3427892, 20037508.3427892],
      tileWidth: 256,
      tileHeight: 256,
      matrixWidth: 16777216,
      matrixHeight: 16777216,
    });
  });

  it("is internally consistent: each matrix halves the cell size; scale = cell / 0.28 mm", () => {
    tms.tileMatrices.forEach((m, z) => {
      const exact = (2 * Math.PI * 6378137) / 256 / 2 ** z;
      expect(Math.abs(m.cellSize - exact) / exact).toBeLessThan(1e-13);
      expect(Math.abs(m.scaleDenominator - exact / 0.00028) / (exact / 0.00028)).toBeLessThan(
        1e-13,
      );
      expect(m.id).toBe(String(z));
      expect(m.matrixHeight).toBe(2 ** z);
    });
  });
});

describe("tile arithmetic", () => {
  it("maps longitude and latitude to columns and rows, row 0 at the north", () => {
    expect(lonToCol(-180, 0)).toBe(0);
    expect(lonToCol(180, 1)).toBe(1); // Clamped onto the last column.
    expect(lonToCol(0.0001, 1)).toBe(1);
    expect(latToRow(85.0511287798066, 1)).toBe(0);
    expect(latToRow(89.9, 1)).toBe(0);
    expect(latToRow(-1, 1)).toBe(1);
    expect(latToRow(-90, 3)).toBe(7);
    // Jakarta at z10.
    expect(lonToCol(106.8, 10)).toBe(815);
    expect(latToRow(-6.2, 10)).toBe(529);
  });

  it("limits each tile matrix to the extent", () => {
    const limits = tileMatrixSetLimits([100, -10, 110, 5], 0, 3);
    expect(limits).toEqual([
      { tileMatrix: "0", minTileRow: 0, maxTileRow: 0, minTileCol: 0, maxTileCol: 0 },
      { tileMatrix: "1", minTileRow: 0, maxTileRow: 1, minTileCol: 1, maxTileCol: 1 },
      { tileMatrix: "2", minTileRow: 1, maxTileRow: 2, minTileCol: 3, maxTileCol: 3 },
      { tileMatrix: "3", minTileRow: 3, maxTileRow: 4, minTileCol: 6, maxTileCol: 6 },
    ]);
  });

  it("uses whole tile matrices without an extent, and every column across the antimeridian", () => {
    expect(tileMatrixSetLimits(null, 2, 2)).toEqual([
      { tileMatrix: "2", minTileRow: 0, maxTileRow: 3, minTileCol: 0, maxTileCol: 3 },
    ]);
    expect(tileMatrixSetLimits([170, -20, -170, -10], 3, 3)[0]).toMatchObject({
      minTileCol: 0,
      maxTileCol: 7,
    });
  });

  it("rejects malformed extents", () => {
    expect(validExtent([0, 0, 1])).toBeUndefined();
    expect(validExtent([0, 10, 1, 5])).toBeUndefined();
    expect(validExtent([0, 0, Number.NaN, 1])).toBeUndefined();
    expect(validExtent([-200, 0, 1, 1])).toBeUndefined();
    expect(validExtent([1, 2, 3, 4])).toEqual([1, 2, 3, 4]);
  });
});
