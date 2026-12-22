import { describe, expect, it } from "vitest";
import {
  searchAttributesProblem,
  searchableAttributes,
  searchCandidates,
  searchQuery,
  searchRule,
} from "./search.js";

const layer = {
  geometryColumn: "geom",
  attributes: [
    { name: "name", type: "text" },
    { name: "code", type: "character varying(10)" },
    { name: "n", type: "integer" },
    { name: "tags", type: "text[]" },
    { name: "geom", type: "geometry(Point,4326)" },
  ],
};

describe("searchable attributes (D-134)", () => {
  it("are the layer's text attributes", () => {
    expect(searchCandidates(layer)).toEqual(["name", "code"]);
  });

  it("refuses others, repeats and more than 10", () => {
    expect(searchAttributesProblem(layer, ["name", "code"])).toBeUndefined();
    expect(searchAttributesProblem(layer, [])).toBeUndefined();
    expect(searchAttributesProblem(layer, ["n", "tags"])).toBe(
      "“n”, “tags” cannot be searched: only registered text attributes can. Attributes that can: name, code.",
    );
    expect(searchAttributesProblem(layer, ["name", "name"])).toBe("An attribute is listed twice.");
    expect(
      searchAttributesProblem(
        layer,
        Array.from({ length: 11 }, (_, i) => `a${i}`),
      ),
    ).toMatch(/At most 10/);
  });

  it("skips a stored attribute that is no longer a text attribute (D-132)", () => {
    expect(searchableAttributes({ ...layer, searchAttributes: ["gone", "code", "n"] })).toEqual([
      "code",
    ]);
  });
});

describe("the query", () => {
  it("is trimmed, with runs of spaces made one, 2 to 100 characters", () => {
    expect(searchQuery("  main   street ")).toBe("main street");
    expect(searchQuery(" a ")).toBeUndefined();
    expect(searchQuery(undefined)).toBeUndefined();
    expect(searchQuery("x".repeat(101))).toBeUndefined();
  });

  it("becomes any of contains on the searchable attributes", () => {
    expect(searchRule(["name", "code"], "st")).toEqual({
      any: [
        { attr: "name", op: "contains", value: "st" },
        { attr: "code", op: "contains", value: "st" },
      ],
    });
  });
});
