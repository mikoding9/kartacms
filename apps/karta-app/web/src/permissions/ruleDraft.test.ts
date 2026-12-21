import { validateRowRule } from "@karta/job-types/row-rule";
import { describe, expect, it } from "vitest";
import {
  checkDraft,
  draftToRule,
  errorsByNode,
  type GroupDraft,
  newGroup,
  ruleToDraft,
  unwrapGeoJson,
} from "./ruleDraft.ts";

const ATTRS = [
  { name: "region", type: "text" },
  { name: "population", type: "integer" },
  { name: "open", type: "boolean" },
  { name: "built", type: "date" },
  { name: "tags", type: "text[]" },
];

const SQUARE = {
  type: "Polygon",
  coordinates: [
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
      [0, 0],
    ],
  ],
};

describe("ruleDraft", () => {
  it("turns typed values into constants by the attribute's kind", () => {
    const root: GroupDraft = {
      ...newGroup([
        { kind: "condition", id: "a", attr: "region", op: "in", value: "West, North ,," },
        { kind: "condition", id: "b", attr: "population", op: "ge", value: " 1000 " },
        { kind: "condition", id: "c", attr: "open", op: "eq", value: "false" },
        { kind: "condition", id: "d", attr: "tags", op: "is_null", value: "ignored" },
      ]),
      mode: "any",
    };
    const { rule } = draftToRule(root, ATTRS);
    expect(rule).toEqual({
      any: [
        { attr: "region", op: "in", values: ["West", "North"] },
        { attr: "population", op: "ge", value: 1000 },
        { attr: "open", op: "eq", value: false },
        { attr: "tags", op: "is_null" },
      ],
    });
    expect(validateRowRule(rule, ATTRS).ok).toBe(true);
  });

  it("negates a group with not, and reads a stored rule back", () => {
    const stored = {
      all: [
        { attr: "region", op: "eq", value: "West" },
        {
          not: {
            any: [
              { attr: "population", op: "lt", value: 10 },
              { op: "intersects", geometry: SQUARE },
            ],
          },
        },
      ],
    } as const;
    const draft = ruleToDraft(stored as never);
    expect(draftToRule(draft, ATTRS).rule).toEqual(stored);
  });

  it("puts each validator error on its node", () => {
    const root = newGroup([
      { kind: "condition", id: "ok", attr: "region", op: "eq", value: "West" },
      { kind: "condition", id: "bad", attr: "population", op: "gt", value: "lots" },
      {
        ...newGroup([
          { kind: "condition", id: "deep", attr: "built", op: "eq", value: "2024-02-30" },
        ]),
        id: "inner",
        not: true,
      },
    ]);
    const checked = checkDraft(root, ATTRS);
    expect(checked.ok).toBe(false);
    expect(checked.errors.get("bad")).toEqual(["Value must be a number"]);
    expect(checked.errors.get("deep")).toEqual(["Value must be a date, as YYYY-MM-DD"]);
    expect(checked.errors.has("ok")).toBe(false);
    expect(checked.paths.get("deep")).toBe("all[2].not.all[0]");
  });

  it("maps errors at a group or the whole rule to the group", () => {
    const paths = new Map([
      ["root", ""],
      ["g", "all[0]"],
    ]);
    const errors = errorsByNode(
      [
        { path: "", message: "has 51 conditions; at most 50 are allowed" },
        { path: "all[0].any", message: "must hold at least one condition" },
      ],
      paths,
    );
    expect(errors.get("root")).toEqual(["This has 51 conditions; at most 50 are allowed"]);
    expect(errors.get("g")).toEqual(["Group must hold at least one condition"]);
  });

  it("unwraps a Feature or a FeatureCollection of one", () => {
    expect(unwrapGeoJson(JSON.stringify(SQUARE))).toEqual({ geometry: SQUARE });
    expect(
      unwrapGeoJson(JSON.stringify({ type: "Feature", properties: {}, geometry: SQUARE })),
    ).toEqual({ geometry: SQUARE });
    expect(
      unwrapGeoJson(
        JSON.stringify({
          type: "FeatureCollection",
          features: [{ type: "Feature", properties: {}, geometry: SQUARE }],
        }),
      ),
    ).toEqual({ geometry: SQUARE });
    expect(unwrapGeoJson("{")).toEqual({ error: "This is not valid JSON." });
    expect(unwrapGeoJson(JSON.stringify({ type: "Point", coordinates: [0, 0] }))).toEqual({
      error: "Paste a Polygon or MultiPolygon, or a feature holding one.",
    });
    expect(unwrapGeoJson(JSON.stringify({ type: "FeatureCollection", features: [] }))).toEqual({
      error: "A FeatureCollection must hold exactly one feature.",
    });
  });

  it("reports pasted text that is not GeoJSON instead of the validator's message", () => {
    const root = newGroup([{ kind: "area", id: "area", text: "not json" }]);
    const checked = checkDraft(root, ATTRS);
    expect(checked.ok).toBe(false);
    expect(checked.errors.get("area")).toEqual(["This is not valid JSON."]);
  });
});
