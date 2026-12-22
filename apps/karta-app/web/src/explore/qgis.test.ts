import { describe, expect, it } from "vitest";
import type { LayerLink } from "./api.ts";
import { qgisSteps, tileTemplate } from "./qgis.ts";

const style: LayerLink = {
  rel: "style",
  href: "https://maps.example.org/pub/layers/parks/style.json",
  title: "Style",
};
const tiles: LayerLink = {
  rel: "ogc-tiles",
  href: "https://maps.example.org/ogc/collections/parks/tiles/WebMercatorQuad",
  title: "OGC API Tiles",
};

describe("tileTemplate", () => {
  it("turns the OGC tileset link into a z/y/x template", () => {
    expect(tileTemplate([tiles])).toBe(
      "https://maps.example.org/ogc/collections/parks/tiles/WebMercatorQuad/{z}/{y}/{x}",
    );
  });

  it("gives nothing for another shape of link", () => {
    expect(tileTemplate([style])).toBeNull();
    expect(tileTemplate([{ ...tiles, href: `${tiles.href}?f=json` }])).toBeNull();
    expect(tileTemplate([{ ...tiles, href: "/relative/tiles/WebMercatorQuad" }])).toBeNull();
    // As the API sends it: the template itself.
    expect(
      tileTemplate([
        {
          ...tiles,
          href: "https://maps.example.org/ogc/collections/parks/tiles/WebMercatorQuad/{z}/{y}/{x}",
        },
      ]),
    ).toBe("https://maps.example.org/ogc/collections/parks/tiles/WebMercatorQuad/{z}/{y}/{x}");
  });
});

describe("qgisSteps", () => {
  it("uses a generic vector tile connection with the tile and style URLs for a vector layer", () => {
    const steps = qgisSteps({ kind: "vector", title: "Parks" }, [style, tiles]);
    expect(steps?.[0]?.text).toMatch(/right-click Vector Tiles and select New Generic Connection/);
    expect(steps?.map((step) => step.copy?.value).filter(Boolean)).toEqual([
      `${tiles.href}/{z}/{y}/{x}`,
      style.href,
    ]);
  });

  it("uses XYZ Tiles for a raster layer with a tile URL", () => {
    const steps = qgisSteps({ kind: "raster", title: "Elevation" }, [style, tiles]);
    expect(steps?.[0]?.text).toMatch(/right-click XYZ Tiles/);
    expect(steps?.filter((step) => step.copy)).toHaveLength(1);
  });

  it("falls back to the style URL for a raster without one", () => {
    const steps = qgisSteps({ kind: "raster", title: "Elevation" }, [style]);
    expect(steps?.[0]?.text).toMatch(/Vector Tiles/);
    expect(steps?.find((step) => step.copy)?.copy?.value).toBe(style.href);
  });

  it("has no steps without a usable link", () => {
    expect(qgisSteps({ kind: "vector", title: "x" }, [])).toBeNull();
  });
});
