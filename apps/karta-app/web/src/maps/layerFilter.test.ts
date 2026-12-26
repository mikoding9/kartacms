import { describe, expect, it } from "vitest";
import { drawnFilter, tileKey } from "./layerFilter.ts";
import type { LayerInfo } from "./MapLayersPanel.tsx";

const layer = (over: Partial<LayerInfo> = {}): LayerInfo => ({
  id: "l1",
  slug: "parks",
  title: "Parks",
  kind: "vector",
  geometryType: "Point",
  extent: null,
  sourceType: "upload",
  geometryColumn: "geom",
  primaryKey: "karta_fid",
  featureIdColumn: null,
  effectiveFeatureId: "karta_fid",
  attributes: [
    { name: "karta_fid", type: "bigint" },
    { name: "name", type: "text" },
  ],
  ...over,
});

describe("a draft's filter for someone who doesn't manage the layer (D-220)", () => {
  const hidden = { geometryColumn: null, primaryKey: null };

  it("is drawn as for its manager, though they aren't told the primary key", () => {
    const rule = { attr: "karta_fid", op: "eq", value: 7 } as const;
    expect(drawnFilter(rule, layer(hidden))).toEqual(drawnFilter(rule, layer()));
    expect(JSON.stringify(drawnFilter(rule, layer(hidden)))).toContain('"id"');
  });

  it("doesn't take a layer's own feature id for the tiles' id", () => {
    const own = { featureIdColumn: "name", effectiveFeatureId: "name" };
    expect(tileKey(layer(own))).toBe("karta_fid");
    expect(tileKey(layer({ ...hidden, ...own }))).toBeNull();
  });
});
