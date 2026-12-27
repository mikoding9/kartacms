import { expect, it } from "vitest";
import { middleMarks } from "./marks.ts";

it("leaves out the values that have no room between their neighbours", () => {
  const marks = ["0", "10", "20", "30", "1000000"].map((text, index) => ({ at: index / 4, text }));
  const kept = (width: number) =>
    middleMarks(marks, width, (text) => text.length * 7).map((mark) => mark.text);
  expect(kept(400)).toEqual(["10", "20", "30"]);
  expect(kept(120)).toEqual(["10"]);
  expect(kept(40)).toEqual([]);
  expect(middleMarks(undefined, 100, () => 1)).toEqual([]);
});
