import { describe, expect, it } from "vitest";
import { crsOptions } from "./formats.ts";

describe("crsOptions", () => {
  it("adds the layer's own system and the configured extras once each", () => {
    expect(crsOptions({ srid: 32748 }, ["EPSG:23830", "EPSG:32748", "EPSG:4326"])).toEqual([
      { value: "EPSG:4326", label: "WGS84 (EPSG:4326)" },
      { value: "EPSG:3857", label: "Web Mercator (EPSG:3857)" },
      { value: "EPSG:32748", label: "The layer's own (EPSG:32748)" },
      { value: "EPSG:23830", label: "EPSG:23830" },
    ]);
  });
});
