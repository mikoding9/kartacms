/** Shared with the worker: tests/test_field_names.py runs the same cases. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isEditorAttributeKey, styleColumns, styleFilterColumns } from "./columns.js";

interface StyleCase {
  name: string;
  columns: string[];
  spec: unknown;
  renamed: unknown;
}

const { from, to, cases } = JSON.parse(
  readFileSync(
    new URL("../../../../../packages/schemas/rules/fixtures/style_fields.json", import.meta.url),
    "utf8",
  ),
) as { from: string; to: string; cases: StyleCase[] };

describe("the fields a style names (D-178)", () => {
  it.each(cases)("$name", ({ columns, spec, renamed }) => {
    expect([...styleColumns(spec)].sort()).toEqual([...columns].sort());
    const after = columns.map((c) => (c === from ? to : c));
    expect([...styleColumns(renamed)].sort()).toEqual(after.sort());
  });
});

describe("the keys of the style form's model that name a field (D-229)", () => {
  it("are attribute, any key ending in Attribute, and a filter's attr", () => {
    for (const key of ["attribute", "attr", "sortAttribute", "heightAttribute"]) {
      expect([key, isEditorAttributeKey(key)]).toEqual([key, true]);
    }
    for (const key of ["attributes", "attribution", "name", "value", "values", "font", "id"]) {
      expect([key, isEditorAttributeKey(key)]).toEqual([key, false]);
    }
  });

  it("finds the fields of every drawing, also in a filter at any depth", () => {
    const drawing = (field: string, other: string) => ({
      id: field,
      name: "kind",
      label: { attribute: field },
      filter: {
        all: [{ attr: other, op: "eq", value: "kind" }, { not: { attr: field, op: "is_null" } }],
      },
    });
    const spec = {
      layers: [],
      metadata: {
        "karta:editor": { version: 2, drawings: [drawing("a", "b"), drawing("c", "d")] },
      },
    };
    expect([...styleColumns(spec)].sort()).toEqual(["a", "b", "c", "d"]);
  });

  it("tells the fields a style's filters name from those its colours and labels name (D-229)", () => {
    const spec = {
      layers: [
        {
          id: "a",
          type: "circle",
          filter: ["all", ["==", ["get", "kind"], "road"], [">", ["get", "floors"], 2]],
          paint: { "circle-color": ["get", "colour"] },
        },
        { id: "b", type: "line", filter: ["==", "old", 1], layout: { "text-field": "{name}" } },
        "not a layer",
      ],
      metadata: {
        "karta:editor": {
          version: 2,
          drawings: [
            {
              id: "main",
              filter: {
                all: [
                  { attr: "kind", op: "eq", value: "road" },
                  { attr: "only_here", op: "is_null" },
                ],
              },
              label: { attribute: "name" },
              categorized: { attribute: "colour" },
            },
            { id: "d2", filter: null, label: { attribute: "title" } },
          ],
        },
      },
    };
    expect([...styleFilterColumns(spec)].sort()).toEqual(["floors", "kind", "old", "only_here"]);
    expect(styleColumns(spec).has("name")).toBe(true);
    for (const none of [
      null,
      "text",
      {},
      { layers: "x", metadata: { "karta:editor": { drawings: 3 } } },
    ]) {
      expect(styleFilterColumns(none).size).toBe(0);
    }
  });
});
