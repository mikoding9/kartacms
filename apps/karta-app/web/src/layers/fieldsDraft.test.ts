import { describe, expect, it } from "vitest";
import type { LayerField } from "../api/types.ts";
import { makeLayer } from "../test/utils.tsx";
import {
  moveRow,
  reconcile,
  renameRow,
  toFields,
  toRows,
  toRules,
  toRulesDraft,
} from "./fieldsDraft.ts";
import { pastedChoices } from "./RulesFields.tsx";

const attributes = [
  { name: "id", type: "integer" },
  { name: "name", type: "text" },
  { name: "area", type: "numeric(10,2)" },
  { name: "opened", type: "date" },
  { name: "geom", type: "geometry(Point,4326)" },
];
const withFields = (fields: LayerField[]) => makeLayer({ attributes, fields });
const plain = withFields([]);
const names = (layer: ReturnType<typeof withFields>) => toRows(layer).map((row) => row.name);
const roundTrip = (fields: LayerField[]) => {
  const layer = withFields(fields);
  return toFields(toRows(layer), layer);
};

describe("the Fields section's model", () => {
  it("has a row per attribute in display order, without the geometry", () => {
    expect(names(plain)).toEqual(["id", "name", "area", "opened"]);
    expect(names(withFields([{ name: "area", label: "Area" }]))).toEqual([
      "area",
      "id",
      "name",
      "opened",
    ]);
  });

  it("sends nothing when nothing is set, and gives stored settings back unchanged", () => {
    expect(roundTrip([])).toEqual([]);
    const fields: LayerField[] = [
      { name: "area", label: "Area", format: { decimals: 0, thousands: true, suffix: " ha" } },
      { name: "opened", popup: false, format: { date: "long" } },
      { name: "name", description: "As signed", display: "link" },
    ];
    expect(roundTrip(fields)).toEqual(fields);
  });

  it("keeps the order on screen: rows before a set one go by name, those after are left out", () => {
    const rows = toRows(plain).map((row) =>
      row.name === "name" ? { ...row, label: "Name" } : row,
    );
    expect(toFields(rows, plain)).toEqual([{ name: "id" }, { name: "name", label: "Name" }]);
  });

  it("sends a move, and nothing once it is moved back", () => {
    const moved = moveRow(toRows(plain), "opened", 0);
    expect(toFields(moved, plain)).toEqual([{ name: "opened" }]);
    expect(toFields(moveRow(moved, "opened", 3), plain)).toEqual([]);
    const down = moveRow(toRows(plain), "id", 1);
    const stored = toFields(down, plain);
    expect(names(withFields(stored))).toEqual(["name", "id", "area", "opened"]);
  });

  it("drops an entry whose column is gone and settings that no longer suit the type", () => {
    expect(
      roundTrip([
        { name: "gone", label: "Gone" },
        { name: "name", label: "Name", format: { decimals: 2 } },
        { name: "area", display: "image" },
      ]),
    ).toEqual([{ name: "name", label: "Name" }, { name: "area" }]);
  });

  it("trims labels but not the text around a number, and leaves out blanks", () => {
    const rows = toRows(plain).map((row) =>
      row.name === "area" ? { ...row, label: " Area ", description: "  ", suffix: " ha" } : row,
    );
    expect(toFields(rows, plain).at(-1)).toEqual({
      name: "area",
      label: "Area",
      format: { suffix: " ha" },
    });
  });

  it("follows the layer's columns under unsaved edits", () => {
    const rows = toRows(plain).map((row) => (row.name === "id" ? { ...row, label: "Id" } : row));
    const next = makeLayer({
      attributes: [
        { name: "id", type: "text" },
        { name: "added", type: "text" },
        { name: "name", type: "text" },
      ],
    });
    const result = reconcile(rows, next);
    expect(result.map((row) => [row.name, row.label, row.kind])).toEqual([
      ["id", "Id", "text"],
      ["name", "", "text"],
      ["added", "", "text"],
    ]);
  });

  it("moves what is unsaved to a renamed field's new name (D-178)", () => {
    const rows = toRows(plain).map((row) =>
      row.name === "area" ? { ...row, label: "Area" } : row,
    );
    const after = renameRow(rows, "area", "size");
    expect(after.map((row) => row.name)).toEqual(["id", "name", "size", "opened"]);
    expect(after[2]?.label).toBe("Area");
    // The new name had joined already: what was typed wins, in its place.
    const joined = [...rows, { ...(rows[2] as (typeof rows)[number]), name: "size", label: "" }];
    expect(renameRow(joined, "area", "size").map((row) => [row.name, row.label])).toEqual([
      ["id", ""],
      ["name", ""],
      ["opened", ""],
      ["size", "Area"],
    ]);
    expect(renameRow(rows, "gone", "x")).toBe(rows);
  });

  it("gives a field that joins its saved settings, so that a save keeps them", () => {
    const draft = toRows(plain).filter((row) => row.name !== "area");
    const now = withFields([{ name: "area", label: "Area" }]);
    expect(reconcile(draft, now).find((row) => row.name === "area")?.label).toBe("Area");
  });
});

describe("rules (D-180)", () => {
  const rulesOf = (field: LayerField) => roundTrip([field])[0]?.rules;

  it("come back as they are stored", () => {
    for (const field of [
      { name: "id", rules: { min: -5, max: 5, default: 1 } },
      {
        name: "name",
        rules: { required: true, choices: [{ value: "a", label: "A" }, { value: "b" }] },
      },
      { name: "name", rules: { maxLength: 5, default: "x" } },
      { name: "opened", rules: { min: "2020-01-01" } },
    ] as LayerField[]) {
      expect(rulesOf(field)).toEqual(field.rules);
    }
  });

  it("leave out what doesn't suit the type, and all of them for the feature id", () => {
    expect(rulesOf({ name: "id", label: "Id", rules: { maxLength: 5 } })).toBeUndefined();
    const layer = { ...withFields([{ name: "id", rules: { min: 1 } }]), effectiveFeatureId: "id" };
    expect(toFields(toRows(layer), layer)).toEqual([]);
  });

  it("drop empty lines of the list, and keep what can't be read for the check", () => {
    const draft = toRulesDraft();
    expect(
      toRules("number", {
        ...draft,
        choices: [
          { value: " 1.0 ", label: " One " },
          { value: "", label: " " },
        ],
      }),
    ).toEqual({ choices: [{ value: 1, label: "One" }] });
    expect(toRules("number", { ...draft, min: "x" })).toEqual({ min: "x" });
    // More digits than a double keeps.
    const big = "9007199254740993";
    expect(toRules("number", { ...draft, max: big })).toEqual({ max: big });
    expect(toRules("boolean", { ...draft, default: "false" })).toEqual({ default: false });
    expect(toRules("text", { ...draft, min: "1", maxLength: " " })).toBeUndefined();
  });

  it("reads a pasted list, with labels after a tab", () => {
    expect(pastedChoices("a\tFirst\r\n\n b \nc\t")).toEqual([
      { value: "a", label: "First" },
      { value: "b", label: "" },
      { value: "c", label: "" },
    ]);
  });
});
