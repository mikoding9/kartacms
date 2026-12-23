import { describe, expect, it } from "vitest";
import {
  countUrl,
  formatCell,
  formatNumber,
  itemsUrl,
  nextSort,
  type Sort,
  sortProblem,
} from "./items.ts";

describe("Data tab helpers (D-153)", () => {
  it("shortens long decimals and keeps the full value", () => {
    expect(formatNumber(0.992156862745098)).toEqual({
      text: "0.992157",
      full: "0.992156862745098",
    });
    expect(formatNumber(1389.5)).toEqual({ text: "1389.5" });
    expect(formatNumber(12345678901)).toEqual({ text: "12345678901" });
    // A value too small for six decimals keeps all of them.
    expect(formatNumber(0.0000001234)).toEqual({ text: "1.234e-7" });
    expect(formatCell(0.5)).toEqual({ text: "0.5" });
  });

  it("puts the map's box in the rows and count URLs, rounded", () => {
    const box: [number, number, number, number] = [13.123456789, 52, 13.5, 52.5];
    expect(itemsUrl("l1", { rule: null, bbox: box })).toBe(
      "/api/layers/l1/items?limit=50&bbox=13.12346%2C52%2C13.5%2C52.5",
    );
    expect(countUrl("l1", { rule: null })).toBe("/api/layers/l1/items/count");
  });

  it("sends the rule as filter, with the sort and the cursor on the rows only (D-163, D-164)", () => {
    const rule = { attr: "a&b", op: "eq", value: "x=1 + “y”" } as const;
    const query = (url: string) =>
      Object.fromEntries(new URL(url, "http://localhost").searchParams.entries());
    expect(query(itemsUrl("l1", { rule, sort: { attr: "a&b", desc: true } }, "c1"))).toEqual({
      limit: "50",
      cursor: "c1",
      sort: "-a&b",
      filter: JSON.stringify(rule),
      "filter-lang": "rule",
    });
    expect(query(itemsUrl("l1", { rule: null, sort: { attr: "a", desc: false } }))).toEqual({
      limit: "50",
      sort: "a",
    });
    expect(query(countUrl("l1", { rule, bbox: [1, 2, 3, 4] }))).toEqual({
      filter: JSON.stringify(rule),
      "filter-lang": "rule",
      bbox: "1,2,3,4",
    });
  });

  it("sorts ascending, then descending, then not at all", () => {
    const steps: (Sort | null)[] = [null];
    for (let i = 0; i < 3; i += 1) steps.push(nextSort(steps.at(-1) ?? null, "a"));
    expect(steps).toEqual([null, { attr: "a", desc: false }, { attr: "a", desc: true }, null]);
    expect(nextSort({ attr: "a", desc: true }, "b")).toEqual({ attr: "b", desc: false });
  });

  it("says why a column cannot be sorted", () => {
    const text = { name: "a", type: "text" };
    const json = { name: "j", type: "jsonb" };
    expect(sortProblem(text, undefined)).toBeNull();
    expect(sortProblem(text, { columns: ["a"], limited: null })).toBeNull();
    expect(sortProblem(text, { columns: [], limited: "too_large" })).toMatch(/no index/);
    expect(sortProblem(text, { columns: [], limited: "no_feature_id" })).toMatch(/no feature id/);
    // An index or an id would not help JSON or an array.
    expect(sortProblem(json, { columns: [], limited: "too_large" })).toMatch(/type has no order/);
    expect(
      sortProblem({ name: "l", type: "integer[]" }, { columns: [], limited: "no_feature_id" }),
    ).toMatch(/type has no order/);
    expect(sortProblem({ name: "x", type: "xml" }, { columns: ["a"], limited: null })).toMatch(
      /type has no order/,
    );
  });
});
