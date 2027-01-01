import { describe, expect, it } from "vitest";
import { fieldLabel, fieldViews } from "./layerFields.ts";

const layer = {
  geometryColumn: "geom",
  attributes: [
    { name: "id", type: "integer" },
    { name: "name", type: "text" },
    { name: "opened", type: "timestamp with time zone" },
    { name: "geom", type: "geometry(Point,4326)" },
  ],
  fields: [
    { name: "opened", label: "Opened", format: { date: "long" as const } },
    { name: "dropped", label: "Dropped" },
    { name: "id", popup: false },
  ],
};

describe("fieldViews", () => {
  it("gives one view per attribute in display order, without the geometry or gone columns", () => {
    expect(fieldViews(layer)).toEqual([
      { name: "opened", kind: "timestamptz", label: "Opened", format: { date: "long" } },
      { name: "id", kind: "number", popup: false },
      { name: "name", kind: "text" },
    ]);
  });

  it("leaves out a format and a display that do not suit the type now", () => {
    const fields = [
      { name: "id", label: "Id", display: "link" as const, format: { date: "iso" as const } },
      { name: "name", display: "image" as const, format: { decimals: 1 } },
      { name: "opened", format: { suffix: " ha", date: "short" as const } },
    ];
    expect(fieldViews({ ...layer, fields })).toEqual([
      { name: "id", kind: "number", label: "Id" },
      { name: "name", kind: "text", display: "image" },
      { name: "opened", kind: "timestamptz", format: { date: "short" } },
    ]);
  });

  it("keeps a template and Markdown only where they suit the type (D-188, D-189)", () => {
    const template = "https://example.org/{value}";
    const fields = [
      { name: "id", display: "link" as const, template },
      { name: "name", display: "markdown" as const },
      { name: "opened", display: "link" as const, template },
    ];
    expect(fieldViews({ ...layer, fields })).toEqual([
      { name: "id", kind: "number", display: "link", template },
      { name: "name", kind: "text", display: "markdown" },
      { name: "opened", kind: "timestamptz" },
    ]);
  });

  it("copes with a layer without settings", () => {
    const { geometryColumn, attributes } = layer;
    expect(fieldViews({ geometryColumn, attributes }).map((view) => view.name)).toEqual([
      "id",
      "name",
      "opened",
    ]);
  });
});

describe("fieldLabel", () => {
  it("is the label or the name", () => {
    expect(fieldLabel(layer, "opened")).toBe("Opened");
    expect(fieldLabel(layer, "id")).toBe("id");
    expect(fieldLabel({ fields: [] }, "name")).toBe("name");
  });
});
