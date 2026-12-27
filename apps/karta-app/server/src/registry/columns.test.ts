/** Shared with the worker: tests/test_field_names.py runs the same cases. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isEditorAttributeKey, styleColumns, styleUses } from "./columns.js";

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

  it("tells what a style uses a field for: its look, its labels or its filters (D-229)", () => {
    const spec = {
      layers: [
        {
          id: "a",
          type: "circle",
          filter: ["all", ["==", ["get", "kind"], "road"], [">", ["get", "floors"], 2]],
          paint: { "circle-color": ["get", "colour"], "circle-radius": ["get", "floors"] },
        },
        {
          id: "b",
          type: "symbol",
          filter: ["==", "old", 1],
          layout: { "text-field": "{name}", "symbol-sort-key": ["get", "rank"] },
        },
        // An order (D-232), and one that comes with the size of a circle.
        { id: "c", type: "line", layout: { "line-sort-key": ["get", "depth"] } },
        {
          id: "d",
          type: "circle",
          layout: { "circle-sort-key": ["-", ["get", "sized"]] },
          paint: { "circle-radius": ["get", "sized"] },
        },
        "not a layer",
      ],
      metadata: {
        "karta:editor": {
          version: 2,
          drawings: [
            {
              id: "main",
              filter: { all: [{ attr: "only_here", op: "is_null" }] },
              label: null,
              size: { attribute: "both" },
              order: { attribute: "both", top: "small" },
            },
            {
              id: "d2",
              filter: null,
              label: { attribute: "title", secondAttribute: "sub", sortAttribute: "order" },
              size: { attribute: "big" },
            },
          ],
        },
      },
    };
    const uses = Object.fromEntries(
      [
        "kind",
        "floors",
        "colour",
        "old",
        "name",
        "only_here",
        "title",
        "big",
        "rank",
        "sub",
        "order",
        "depth",
        "sized",
        "both",
        "none",
      ].map((n) => [n, styleUses(spec, n)]),
    );
    expect(uses).toEqual({
      kind: ["filter"],
      floors: ["look", "filter"],
      colour: ["look"],
      old: ["filter"],
      name: ["label"],
      only_here: ["filter"],
      title: ["label"],
      // Which label wins, and its second line (D-231): the labels', not the look's.
      rank: ["label"],
      sub: ["label"],
      order: ["label"],
      big: ["look"],
      depth: ["order"],
      sized: ["look"],
      both: ["look", "order"],
      none: [],
    });
    // Version 1 of the editor's model: one drawing's settings at the top.
    const v1 = {
      layers: [],
      metadata: {
        "karta:editor": {
          version: 1,
          label: { attribute: "name" },
          categorized: { attribute: "kind" },
        },
      },
    };
    expect(styleUses(v1, "name")).toEqual(["label"]);
    expect(styleUses(v1, "kind")).toEqual(["look"]);
    // Raised shapes and heat maps (D-234), and settings that nothing is drawn by now.
    const get = (field: string) => ["to-number", ["get", field], 0];
    const marks = {
      layers: [
        {
          type: "fill-extrusion",
          paint: {
            "fill-extrusion-color": ["get", "colour"],
            "fill-extrusion-height": get("floors"),
            "fill-extrusion-base": ["min", get("from"), get("floors")],
          },
        },
        {
          type: "heatmap",
          paint: { "heatmap-weight": ["case", ["==", ["get", "size"], null], 0, 1] },
        },
        { type: "heatmap", paint: { "heatmap-weight": ["get", "own"] } },
      ],
      metadata: {
        "karta:editor": {
          version: 2,
          drawings: [
            {
              mark: "raised",
              raised: { heightAttribute: "floors", baseAttribute: "from" },
              heat: { weightAttribute: "hidden" },
            },
          ],
        },
      },
    };
    expect(
      Object.fromEntries(
        ["colour", "floors", "from", "size", "own", "hidden"].map((n) => [n, styleUses(marks, n)]),
      ),
    ).toEqual({
      colour: ["look"],
      floors: ["height"],
      from: ["base"],
      size: ["weight"],
      own: ["look"],
      hidden: ["look"],
    });
    for (const none of [null, "text", {}, { layers: "x", metadata: { "karta:editor": 3 } }]) {
      expect(styleUses(none, "kind")).toEqual([]);
    }
  });
});
