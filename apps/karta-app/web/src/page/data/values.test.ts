import type { DataValue } from "@karta/job-types/map-data";
import { describe, expect, it } from "vitest";
import type { StyleLayer } from "../../api/types.ts";
import { deriveLegend } from "../../legend/derive.ts";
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

/** As the page has them: from the legend of a layer drawn with this colour. */
const mapColours = (color: unknown) =>
  legendColours(
    deriveLegend({
      layers: [{ id: "l", type: "circle", paint: { "circle-color": color } }] as StyleLayer[],
    }),
  );

const parts = (...values: DataValue[]) => values.map((value) => ({ value }));

describe("the number of a block (D-214)", () => {
  const year = { name: "year", kind: "number" } as const;
  const of = (kind: "min" | "max" | "sum" | "avg") => ({ of: kind, field: "year" });
  const grouped = (n: number, decimals = 0) =>
    n.toLocaleString(undefined, {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    });

  it("writes the smallest and the largest as the field is written", () => {
    expect(totalText(1347, of("min"), year, undefined)).toBe("1347");
    expect(totalText(1347, of("max"), year, 0)).toBe("1347");
    // As on a visitor's page, for a field without settings.
    expect(totalText(1347, of("min"), undefined, undefined)).toBe("1347");
    expect(totalText(1347, of("max"), undefined, 1)).toBe(
      (1347).toLocaleString(undefined, { minimumFractionDigits: 1, useGrouping: false }),
    );
    expect(totalText(7.4, of("max"), year, undefined)).toBe("7.4");
    expect(totalText(1234.56, of("max"), year, undefined)).toBe("1235");
    const area = { ...year, format: { thousands: true, suffix: " ha" } };
    expect(totalText(1347, of("max"), area, undefined)).toBe(`${grouped(1347)} ha`);
    expect(totalText(1347, of("max"), area, 1)).toBe(`${grouped(1347, 1)} ha`);
    const plain = { ...year, format: { suffix: " ha" } };
    expect(totalText(1347, of("max"), plain, 0)).toBe("1347 ha");
  });

  it("keeps the separators of what Karta counts and adds up", () => {
    expect(totalText(21903, undefined, undefined, undefined)).toBe(grouped(21903));
    expect(totalText(21903, of("sum"), year, undefined)).toBe(grouped(21903));
    expect(totalText(1893, of("avg"), year, 0)).toBe(grouped(1893));
    // The field's own format says, once it has one.
    expect(totalText(1893.4, of("avg"), { ...year, format: { decimals: 0 } }, undefined)).toBe(
      "1893",
    );
  });
});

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
    const none = legendColours(null);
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
    const depth = ["match", ["get", "depth"], "Shallow", "#fc0", "Middle", "#f60", "#c39"];
    const colours = mapColours(depth);
    // "Deep" is drawn in the colour for all others, and so is a row without a value.
    expect(partColours(parts("Shallow", "Middle", "Deep", null), colours, new Map())).toEqual([
      "#fc0",
      "#f60",
      "#c39",
      "#c39",
    ]);
    // Values that the legend hardly knows are about something else.
    expect(partColours(parts("x", "y", "z"), colours, new Map())[0]).toBe(seriesColour(0));
    expect(partColours(parts("Shallow", "y", "z"), colours, new Map())[1]).toBe(seriesColour(1));
  });

  it("gives the colour for all others only to values that the map draws in it", () => {
    const of = (color: unknown, ...values: DataValue[]) =>
      partColours(parts(...values), mapColours(color), new Map());
    const kind = ["get", "kind"];
    // Several values with one colour, and one that is not drawn.
    const some = ["match", kind, [1, 2], "#f00", 3, "transparent", "#999"];
    expect(of(some, 1, 2, 3, 4)).toEqual(["#f00", "#f00", REST_COLOUR, "#999"]);
    // No colour for the others, and one of its own for no value.
    expect(of(["match", kind, "a", "#f00", "transparent"], "a", "b")).toEqual([
      "#f00",
      REST_COLOUR,
    ]);
    const nodata = ["case", ["==", kind, null], "#ccc", ["match", kind, "a", "#f00", "#999"]];
    expect(of(nodata, "a", "b", null)).toEqual(["#f00", "#999", "#ccc"]);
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
