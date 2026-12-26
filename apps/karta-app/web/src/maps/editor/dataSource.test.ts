import { type ChartBlock, dataBlockProblem, type FilterBlock } from "@karta/job-types/map-data";
import type { MapDesign } from "@karta/job-types/map-design";
import { describe, expect, it } from "vitest";
import type { LayerInfo } from "../MapLayersPanel.tsx";
import { forLayers } from "./copyDesign.ts";
import { dataSource, firstField, refit } from "./dataSource.ts";

const info = (over: Record<string, unknown> = {}) =>
  ({
    id: "l1",
    title: "Parks",
    kind: "vector",
    sourceType: "upload",
    primaryKey: "gid",
    geometryColumn: "geom",
    attributes: [
      { name: "gid", type: "bigint" },
      { name: "geom", type: "geometry" },
      { name: "name", type: "text" },
      { name: "kind", type: "text" },
      { name: "area", type: "double precision" },
      { name: "opened", type: "date" },
    ],
    fields: [{ name: "kind", label: "Kind of park" }],
    ...over,
  }) as unknown as LayerInfo;
const parks = dataSource(info());
const plain = dataSource(
  info({ id: "l2", title: "Plain", attributes: [{ name: "gid", type: "bigint" }] }),
);
if (!parks || !plain) throw new Error("both have rows");

const chart = (over: Partial<ChartBlock> = {}): ChartBlock => ({
  id: "c",
  type: "chart",
  form: "bars",
  field: "kind",
  layer: "l1",
  ...over,
});

describe("the layers a number, a chart or a filter can use (D-211)", () => {
  it("offers no raster, no remote layer and none that can't be read", () => {
    expect(dataSource(info({ kind: "raster" }))).toBeNull();
    expect(dataSource(info({ sourceType: "remote" }))).toBeNull();
    expect(dataSource(info({ attributes: undefined }))).toBeNull();
    expect(parks.fields.map((f) => f.name)).not.toContain("geom");
  });

  it("starts with a category rather than a name or the key", () => {
    expect(firstField(parks, ["text"])).toBe("kind");
    expect(firstField(parks, ["number"])).toBe("area");
    expect(firstField(plain, ["number"])).toBe("gid");
    expect(firstField(plain, ["date"])).toBeUndefined();
  });

  it("changes the form with a field that suits it, and drops what no longer fits", () => {
    const average = chart({ measure: { of: "avg", field: "area" } });
    const pie = refit({ ...average, form: "pie" }, parks);
    expect(pie).not.toHaveProperty("measure");
    expect(pie?.field).toBe("kind");
    const line = refit(chart({ form: "line" }), parks);
    expect(line?.field).toBe("opened");
    const back = refit({ ...(line as ChartBlock), form: "bars", by: "kind" }, parks);
    expect(back).not.toHaveProperty("by");
    const histogram = refit({ ...average, form: "histogram" }, parks);
    expect(histogram).toMatchObject({ field: "area" });
    for (const block of [pie, line, back, histogram]) {
      expect(block && dataBlockProblem(block, parks.fields)).toBeUndefined();
    }
  });

  it("can't go to a layer without a field for it", () => {
    expect(refit(chart({ form: "line", field: "opened" }), plain)).toBeNull();
    const filter: FilterBlock = {
      id: "f",
      type: "filter",
      form: "range",
      field: "area",
      layer: "l1",
      also: [{ layer: "l2", field: "gid" }],
    };
    expect(refit(filter, plain)).toMatchObject({ layer: "l2", field: "gid", also: [] });
  });

  it("leaves out blocks of layers that the other map doesn't have", () => {
    const design = {
      version: 1,
      panels: [{ id: "p", place: "left", blocks: [chart(), chart({ id: "d", layer: "l9" })] }],
    } as MapDesign;
    const [panel] = forLayers(design, new Set(["l1"])).panels ?? [];
    expect(panel?.blocks.map((b) => b.id)).toEqual(["c"]);
  });
});
