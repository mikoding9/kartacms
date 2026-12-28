import {
  type ChartBlock,
  dataBlockProblem,
  FIELD_KINDS,
  type FilterBlock,
} from "@karta/job-types/map-data";
import type { MapDesign } from "@karta/job-types/map-design";
import { describe, expect, it } from "vitest";
import type { LayerInfo } from "../MapLayersPanel.tsx";
import { forLayers } from "./copyDesign.ts";
import { dataSource, firstField, refit } from "./dataSource.ts";
import { LAYOUTS } from "./layouts.ts";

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

  it("starts with what has few values, not with what differs on every row", () => {
    const quakes = dataSource(
      info({
        primaryKey: "karta_fid",
        fields: [],
        attributes: [
          { name: "karta_fid", type: "bigint" },
          { name: "geom", type: "geometry" },
          { name: "id", type: "text" },
          { name: "time", type: "bigint" },
          { name: "longitude", type: "double precision" },
          { name: "mag", type: "double precision" },
          { name: "place", type: "text" },
          { name: "url", type: "text" },
          { name: "detail", type: "text" },
          { name: "felt", type: "integer" },
          { name: "tsunami", type: "integer" },
          { name: "magType", type: "text" },
          { name: "title", type: "text" },
        ],
      }),
    );
    if (!quakes) throw new Error("has rows");
    // A chart by category and a filter by values.
    expect(firstField(quakes, FIELD_KINDS.parts)).toBe("magType");
    expect(firstField(quakes, FIELD_KINDS.values)).toBe("magType");
    // A histogram, a sum, a range.
    expect(firstField(quakes, ["number"])).toBe("mag");
    const layout = LAYOUTS.find((l) => l.name === "Dashboard")?.make([quakes]);
    const blocks = layout?.panels.flatMap((panel) => panel.blocks) ?? [];
    expect(blocks.find((b) => b.type === "chart")).toMatchObject({ field: "magType" });
    expect(blocks.find((b) => b.type === "filter")).toMatchObject({ field: "magType" });

    const field = (name: string, type: string) => ({ name, type, label: name, key: false });
    const of = (...fields: ReturnType<typeof field>[]) => ({ id: "l", title: "L", fields });
    // Yes or no before free text; whole numbers before measured ones; a name before an address.
    expect(
      firstField(of(field("remarks", "text"), field("open", "boolean")), FIELD_KINDS.parts),
    ).toBe("open");
    expect(
      firstField(of(field("area", "numeric"), field("floors", "integer")), FIELD_KINDS.parts),
    ).toBe("floors");
    expect(firstField(of(field("website", "text"), field("name", "text")), FIELD_KINDS.parts)).toBe(
      "name",
    );
    expect(
      firstField(of(field("LandUse", "text"), field("owner", "text")), FIELD_KINDS.parts),
    ).toBe("LandUse");
    // Only what there is.
    expect(firstField(of(field("id", "text")), FIELD_KINDS.parts)).toBe("id");
  });

  it("prefers the fields that somebody labelled or kept in the popups", () => {
    const quakes = (fields: object[]) =>
      dataSource(
        info({
          fields,
          attributes: [
            { name: "gid", type: "bigint" },
            { name: "code", type: "text" },
            { name: "magtype", type: "text" },
            { name: "status", type: "text" },
            { name: "alert", type: "text" },
            { name: "gap", type: "real" },
            { name: "mag", type: "real" },
            { name: "place", type: "text" },
          ],
        }),
      ) as NonNullable<typeof parks>;
    const dashboard = (source: ReturnType<typeof quakes>) =>
      LAYOUTS.find((l) => l.name === "Dashboard")
        ?.make([source])
        .panels.flatMap((panel) => panel.blocks)
        .filter((b) => b.type === "chart" || b.type === "filter");
    const byStatus = [
      { type: "chart", form: "bars", field: "status" },
      { type: "filter", form: "values", field: "status" },
    ];
    expect(dashboard(quakes([]))).toMatchObject(byStatus);
    const alert = quakes([{ name: "alert", label: "Alert" }]);
    expect(dashboard(alert)).toMatchObject([
      { field: "alert", heading: "Alert" },
      { field: "alert" },
    ]);
    // Kept in the popups, as others were taken out.
    const hidden = ["code", "magtype", "alert", "gap"].map((name) => ({ name, popup: false }));
    expect(dashboard(quakes(hidden))).toMatchObject(byStatus);
    // No category among them: the number says more than a code nobody chose.
    const labelled = quakes([
      { name: "mag", label: "Magnitude" },
      { name: "place", label: "Place" },
    ]);
    expect(dashboard(labelled)).toMatchObject([
      { type: "chart", form: "histogram", field: "mag", heading: "Magnitude" },
      { type: "filter", form: "range", field: "mag" },
    ]);
    // A label makes no category of an address, nor an amount of an identifier.
    expect(dashboard(quakes([{ name: "place", label: "Place" }]))).toMatchObject(byStatus);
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

  it("keeps a chart's colours only for the values they were chosen for (D-233)", () => {
    const colors = [{ value: "a", color: "#ff0000" }];
    const own = chart({ field: "kind", color: "#00ff00", colors });
    expect(refit({ ...own, form: "ring" }, parks)).toEqual({
      ...chart({ field: "kind", form: "ring" }),
      colors,
    });
    const histogram = refit({ ...own, form: "histogram" }, parks);
    expect(histogram).toMatchObject({ field: "area", color: "#00ff00" });
    expect(histogram).not.toHaveProperty("colors");
    const other = dataSource(info({ id: "l3" }));
    expect(refit(own, other ?? undefined)).not.toHaveProperty("colors");
  });
});
