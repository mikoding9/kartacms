import type { DataValue } from "@karta/job-types/map-data";
import { describe, expect, it } from "vitest";
import type { Legend } from "../../legend/types.ts";
import { slice } from "./DataBlocks.tsx";
import { linePath } from "./Plots.tsx";
import { boxText } from "./rows.ts";
import {
  allSteps,
  legendColours,
  partColours,
  REST_COLOUR,
  seriesColour,
  ticks,
  totalText,
  valueText,
} from "./values.ts";

const parts = (...values: DataValue[]) => values.map((value) => ({ value }));

describe("what charts are drawn from (D-214)", () => {
  it("has round axis steps that hold every number, from zero", () => {
    expect(ticks(0, 4321)).toEqual([0, 2000, 4000, 6000]);
    expect(ticks(-3, 5)).toEqual([-5, 0, 5]);
    expect(ticks(0, 0.3)).toEqual([0, 0.1, 0.2, 0.3]);
    expect(ticks(0, 0)).toEqual([0, 1]);
  });

  it("fills the steps without rows", () => {
    expect(allSteps("2023-11-01", "2024-02-01", "month")).toEqual([
      "2023-11-01",
      "2023-12-01",
      "2024-01-01",
      "2024-02-01",
    ]);
    expect(allSteps("2024-02-26", "2024-03-11", "week")).toHaveLength(3);
    expect(allSteps("2020-01-01", "2024-01-01", "year")).toHaveLength(5);
  });

  it("keeps a value's colour when others go and come", () => {
    const seen = new Map<DataValue, number>();
    const none = new Map<string, string>();
    expect(partColours(parts("a", "b", "c"), none, seen)).toEqual([0, 1, 2].map(seriesColour));
    expect(partColours(parts("c", "a"), none, seen)).toEqual([2, 0].map(seriesColour));
    // "d" takes the free place of "b".
    expect(partColours(parts("d", "c"), none, seen)[1]).toBe(seriesColour(2));
    const many = parts("1", "2", "3", "4", "5", "6", "7");
    const colours = partColours(many, none, new Map());
    expect(new Set(colours).size).toBe(7);
    expect(colours[6]).toBe(REST_COLOUR);
  });

  it("takes the map's own colours when its legend is about the same values", () => {
    const legend = {
      blocks: [
        {
          kind: "rows",
          rows: [
            { key: "value:park", label: "Park", symbols: [{ kind: "fill", color: "#0a0" }] },
            { key: "other", label: "Other", symbols: [{ kind: "fill", color: "#999" }] },
          ],
        },
      ],
    } as unknown as Legend;
    const colours = legendColours(legend);
    expect([...colours]).toEqual([["park", "#0a0"]]);
    expect(partColours(parts("park", null), colours, new Map())).toEqual(["#0a0", REST_COLOUR]);
    expect(partColours(parts("x", "y", "z"), colours, new Map())[0]).toBe(seriesColour(0));
  });

  it("names what has no text, and writes numbers as the field does", () => {
    expect([null, "", true, false].map((v) => valueText(v, undefined))).toEqual([
      "No value",
      "Empty text",
      "Yes",
      "No",
    ]);
    const area = { name: "area", kind: "number" as const, format: { suffix: " ha" } };
    expect(totalText(12, { of: "sum", field: "area" }, area, 1)).toMatch(/^12[.,]0 ha$/);
    // A count of rows has no unit.
    expect(totalText(12, undefined, area, undefined)).toBe("12");
    expect(totalText(null, undefined, undefined, undefined)).toBe("—");
  });

  it("draws a whole ring, and breaks a line where nothing is known", () => {
    expect(slice(0, 1, 50, 30)).not.toContain("NaN");
    expect(slice(0, 1, 50, 0)).toMatch(/A 50 50 0 1 1 -0\.003/);
    expect(
      linePath(
        [1, null, 2, 3],
        (x) => x,
        (y) => y,
      ),
    ).toBe("M0.0 1.0 M2.0 2.0 L3.0 3.0");
  });

  it("asks for the box in view, over the date line and of the whole world too", () => {
    expect(boxText(106.7012345, -6.3, 106.9, -6.1)).toBe("106.7012,-6.3,106.9,-6.1");
    expect(boxText(170, -10, 190, 10)).toBe("170,-10,-170,10");
    expect(boxText(-300, -95, 300, 95)).toBe("-180,-90,180,90");
  });
});
