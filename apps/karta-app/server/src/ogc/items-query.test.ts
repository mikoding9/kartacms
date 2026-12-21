import { describe, expect, it } from "vitest";
import type { CachedLayer } from "../catalog/cache.js";
import { InvalidParameter, itemsRequest } from "./items-query.js";

const layer = { attributes: [], timeAttribute: null } as unknown as CachedLayer;
const CRS84 = "http://www.opengis.net/def/crs/OGC/1.3/CRS84";
const EPSG4326 = "http://www.opengis.net/def/crs/EPSG/0/4326";
const options = { crsList: [CRS84, EPSG4326], maxLimit: 100 };
const box = (bbox: string, crs?: string) =>
  itemsRequest(layer, new URLSearchParams({ bbox, ...(crs ? { "bbox-crs": crs } : {}) }), options)
    .bbox?.box;

describe("bbox", () => {
  it("clamps a geographic box that reaches past a pole", () => {
    expect(box("-10,-95,10,100")).toEqual([-10, -90, 10, 90]);
    // EPSG:4326 is latitude first.
    expect(box("-131.5,-88.8,180,88.8", EPSG4326)).toEqual([-90, -88.8, 90, 88.8]);
  });

  it("refuses a south edge north of the north edge, or a box beyond a pole", () => {
    expect(() => box("0,10,1,5")).toThrow(InvalidParameter);
    expect(() => box("0,91,1,95")).toThrow("beyond a pole");
  });

  it("keeps a box across the antimeridian", () => {
    expect(box("170,-5,-170,5")).toEqual([170, -5, -170, 5]);
  });
});
