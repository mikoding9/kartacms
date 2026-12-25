import { expect, it } from "vitest";
import { statsOf } from "./shownStats.ts";

const of = (values: unknown[]) => values.map((n, id) => ({ id, properties: { n } }));

it("counts a feature that several tiles hold once, and the ones without a value", () => {
  const features = [...of(["a", "b", "b", null]), ...of(["a"]), { id: 9, properties: null }];
  expect(statsOf(features, { name: "n", type: "text" }, false, 5)).toEqual({
    attribute: { name: "n", type: "text" },
    count: 5,
    nulls: 2,
    values: [
      { value: "b", count: 2 },
      { value: "a", count: 1 },
    ],
  });
});

it("finds the range and the breaks of numbers", () => {
  const stats = statsOf(of([1, 2, 3, 11]), { name: "n", type: "integer" }, true, 2);
  expect(stats?.numeric).toEqual({
    min: 1,
    max: 11,
    breaks: { equalInterval: [6], quantile: [2] },
  });
});

it("is nothing where no feature has a value", () => {
  expect(statsOf(of([null]), { name: "n", type: "integer" }, true, 2)).toBeNull();
  expect(statsOf([], { name: "n", type: "text" }, false, 2)).toBeNull();
});
