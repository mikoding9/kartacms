import { expect, it } from "vitest";
import { scaleOf } from "./MapReadout.tsx";

it("says the scale at a zoom and latitude", () => {
  // The usual table is for 256 px tiles, one zoom higher: 1:295,828,764 at zoom 1.
  expect(scaleOf(0, 0)).toBe(300_000_000);
  expect(scaleOf(14, 60)).toBe(scaleOf(15, 0));
});
