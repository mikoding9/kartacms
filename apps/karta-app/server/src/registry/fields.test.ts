import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { LayerField } from "../db/schema.js";
import {
  describedAttributes,
  fieldsBodyProblem,
  fieldsProblem,
  fieldViews,
  LayerFieldSchema,
  popupTitleOf,
  popupTitleProblem,
  readersFields,
} from "./fields.js";

const layer = {
  kind: "vector" as const,
  sourceType: "postgis_table" as const,
  geometryColumn: "geom",
  featureIdColumn: null,
  primaryKey: "id",
  attributes: [
    { name: "id", type: "integer" },
    { name: "name", type: "text" },
    { name: "area", type: "numeric(10,2)" },
    { name: "seen", type: "timestamp with time zone" },
    { name: "geom", type: "geometry" },
    { name: "tags", type: "text[]" },
  ],
};
const TEMPLATE = "https://photos.example.com/{value}.jpg";
const raster = { ...layer, kind: "raster" as const, sourceType: "upload" as const };
const remote = { ...layer, sourceType: "remote" as const };
const Body = z.strictObject({
  fields: z.array(LayerFieldSchema).optional(),
  popupTitle: z.string().nullable().optional(),
});

describe("field settings (D-158)", () => {
  it("accepts settings that suit each attribute", () => {
    expect(
      fieldsProblem(layer, [
        { name: "area", format: { decimals: 0, thousands: true, prefix: "~", suffix: " ha" } },
        { name: "seen", format: { date: "iso" } },
        { name: "name", display: "image" },
        { name: "id", display: "image", template: TEMPLATE },
        { name: "tags", label: "Tags", popup: false },
      ]),
    ).toBeUndefined();
    expect(fieldsProblem(raster, [])).toBeUndefined();
  });

  it.each<[LayerField[], string, string]>([
    [[{ name: "nope" }], "nope", "is not an attribute"],
    [[{ name: "geom" }], "geom", "is the geometry"],
    [[{ name: "id" }, { name: "id" }], "id", "is listed twice"],
    [[{ name: "name", format: { decimals: 1 } }], "name", "for numbers"],
    [[{ name: "id", format: { date: "iso" } }], "id", "for dates and timestamps"],
    [[{ name: "seen", format: { suffix: "x" } }], "seen", "for numbers"],
    [[{ name: "tags", display: "link" }], "tags", "only text can"],
    [[{ name: "id", display: "link" }], "id", "needs an address"],
    [[{ name: "id", display: "markdown" }], "id", "only text can"],
    [[{ name: "area", display: "link", template: TEMPLATE }], "area", "only text can"],
    [[{ name: "name", template: TEMPLATE }], "name", "Only a link or an image"],
    [[{ name: "name", display: "link", template: "https://{value}/" }], "name", "after the host"],
  ])("refuses %j", (fields, attribute, message) => {
    const problem = fieldsProblem(layer, fields);
    expect(problem?.attribute).toBe(attribute);
    expect(problem?.message).toContain(message);
  });

  it("refuses layers without field settings", () => {
    for (const other of [raster, remote]) {
      expect(fieldsProblem(other, [{ name: "id" }])?.message).toMatch(/^Only vector layers/);
      expect(popupTitleProblem(other, "id")).toMatch(/^Only vector layers/);
      expect(popupTitleProblem(other, null)).toBeUndefined();
    }
    expect(popupTitleProblem(layer, "id")).toBeUndefined();
    expect(popupTitleProblem(layer, "geom")).toContain("“geom”");
  });

  it("trims text, except the prefix and suffix", () => {
    const field = {
      name: "id",
      label: " A ",
      description: " B ",
      format: { prefix: " ", suffix: " ha" },
    };
    expect(LayerFieldSchema.parse(field)).toEqual({
      name: "id",
      label: "A",
      description: "B",
      format: { prefix: " ", suffix: " ha" },
    });
  });

  it.each([
    [{ label: "  " }, "label must be 1 to 100"],
    [{ label: "x".repeat(101) }, "label must be 1 to 100"],
    [{ description: "x".repeat(501) }, "description must be 1 to 500"],
    [{ format: { suffix: "x".repeat(21) } }, "suffix must be 1 to 20"],
    [{ format: { prefix: "" } }, "prefix must be 1 to 20"],
    [{ format: { decimals: 1.5 } }, "decimals must be a whole number"],
    [{ format: { decimals: 11 } }, "decimals must be a whole number"],
    [{ format: { date: "full" } }, "date must be short"],
    [{ template: "x".repeat(501) }, "template must be 1 to 500"],
    [{ display: "video" }, "display must be link, image or markdown"],
    [{ colour: "red" }, "colour"],
    [{ format: { colour: "red" } }, "colour"],
  ])("names the attribute of a shape error: %j", (settings, message) => {
    const raw = { fields: [{ name: "id" }, { name: "name", ...settings }] };
    const parsed = Body.safeParse(raw);
    if (parsed.success) throw new Error("expected an error");
    const problem = fieldsBodyProblem(parsed.error, raw);
    expect(problem).toMatchObject({ error: "invalid_fields", attribute: "name" });
    expect(problem?.message).toContain(message);
  });

  it("answers shape errors without an attribute, and leaves other bodies alone", () => {
    const of = (raw: unknown) => {
      const parsed = Body.safeParse(raw);
      return parsed.success ? "ok" : fieldsBodyProblem(parsed.error, raw);
    };
    expect(of({ fields: "x" })).toMatchObject({ error: "invalid_fields" });
    expect(of({ fields: [null] })).toMatchObject({ error: "invalid_fields" });
    expect(of({ fields: [{ label: "x" }] })).not.toHaveProperty("attribute");
    expect(of({ popupTitle: 3 })).toMatchObject({ error: "invalid_popup_title" });
    expect(of({ fields: "x", nope: 1 })).toBeUndefined();
    expect(of(undefined)).toBeUndefined();
  });

  it("views only what fits now, in order", () => {
    const fields: LayerField[] = [
      { name: "seen", label: "Seen", format: { decimals: 2, date: "short" } },
      { name: "gone", label: "Gone" },
      { name: "id", display: "link", format: { date: "iso" }, popup: false },
      { name: "geom", label: "Shape" },
    ];
    expect(fieldViews({ ...layer, fields })).toEqual([
      { name: "seen", kind: "timestamptz", label: "Seen", format: { date: "short" } },
      { name: "id", kind: "number", popup: false },
    ]);
    expect(popupTitleOf({ ...layer, popupTitle: "gone" })).toBeNull();
    expect(popupTitleOf({ ...layer, popupTitle: "name" })).toBe("name");
  });

  it("views templates and Markdown while they suit the type, and readers get them too", () => {
    const fields: LayerField[] = [
      { name: "id", display: "link", template: TEMPLATE },
      { name: "name", display: "markdown" },
      { name: "area", display: "link", template: TEMPLATE },
    ];
    expect(fieldViews({ ...layer, fields })).toEqual([
      { ...fields[0], kind: "number" },
      { ...fields[1], kind: "text" },
      { name: "area", kind: "number" },
    ]);
    expect(readersFields(fields)).toEqual(fields);
  });

  it("orders attributes for the catalogue: configured first, then table order", () => {
    const attributes = layer.attributes.slice(0, 3);
    expect(
      describedAttributes(attributes, [{ name: "gone" }, { name: "area", label: "Area" }]).map(
        (a) => [a.name, a.label, a.description],
      ),
    ).toEqual([
      ["area", "Area", null],
      ["id", null, null],
      ["name", null, null],
    ]);
  });
});

describe("rules for editing (D-180)", () => {
  const upload = { ...layer, sourceType: "upload" as const };
  const labelled = { value: "a", label: "A" };

  it("are for uploaded layers, and never for the feature id", () => {
    const fields = [{ name: "name", rules: { required: true as const } }];
    expect(fieldsProblem(upload, fields)).toBeUndefined();
    expect(fieldsProblem(layer, fields)?.message).toContain("only an uploaded layer");
    expect(fieldsProblem(layer, [{ name: "name", rules: {} }])).toBeUndefined();
    const id = [{ name: "id", rules: { required: true as const } }];
    expect(fieldsProblem(upload, id)?.message).toContain("feature id");
    const chosen = { ...upload, featureIdColumn: "name" };
    expect(fieldsProblem(chosen, fields)?.message).toContain("feature id");
  });

  it("reach maps and readers as the choices' labels only, while they fit the type", () => {
    const fields: LayerField[] = [
      { name: "name", rules: { required: true, choices: [labelled, { value: "b" }] } },
      { name: "area", rules: { min: 1, choices: [{ value: "x", label: "X" }] } },
    ];
    expect(fieldViews({ ...upload, fields })).toEqual([
      { name: "name", kind: "text", rules: { choices: [labelled] } },
      { name: "area", kind: "number" },
    ]);
    expect(readersFields([fields[0] as LayerField, { name: "id", rules: { min: 1 } }])).toEqual([
      { name: "name", rules: { choices: [labelled] } },
      { name: "id" },
    ]);
  });
});
