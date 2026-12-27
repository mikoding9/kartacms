/** Typed edges, colours changed by hand and smooth colours (D-233). */
import { validateStyleMin } from "karta-test-style-spec";
import { describe, expect, it } from "vitest";
import type { StyleLayer } from "../api/types.ts";
import { deriveLegend } from "../legend/derive.ts";
import {
  addPoint,
  changedByHand,
  classesToAsk,
  readPoints,
  readTyped,
  removePoint,
  toOwn,
  withCount,
  withOwnCount,
  withoutHandColors,
  withRamp,
  withSmooth,
  withStatistics,
} from "./classes.ts";
import { categoryColor, classColors } from "./colors.ts";
import { jsonOnlyReasons } from "./jsonOnly.ts";
import {
  categoriesFromValues,
  defaultDrawing,
  type GraduatedSettings,
  mainColor,
  modelOf,
  modelToSpec,
  readModel,
  withoutModel,
} from "./model.ts";
import { previewLayers } from "./preview.ts";

const RED = "#ff0000";
const settings = (change: Partial<GraduatedSettings> = {}): GraduatedSettings => {
  const breaks = change.breaks ?? [10, 20, 30];
  const classes = change.smooth?.length ?? breaks.length + 1;
  return {
    attribute: "pop",
    method: "quantile",
    classes,
    ramp: "blues",
    breaks,
    colors: classColors("blues", classes),
    noDataColor: "#d1d5db",
    ...change,
  };
};
const hand = (base: GraduatedSettings, at: number, color = RED): GraduatedSettings => ({
  ...base,
  colors: base.colors.with(at, color),
});
const drawn = (graduated: GraduatedSettings) => ({
  ...defaultDrawing("point"),
  kind: "graduated" as const,
  graduated,
});

describe("colours changed by hand", () => {
  it("are those the ramp would not give, so a style saved before has none", () => {
    expect(changedByHand(settings())).toEqual([false, false, false, false]);
    expect(changedByHand(hand(settings(), 2))).toEqual([false, false, true, false]);
  });

  it("stay with their class when the ramp or the number of classes changes", () => {
    const greens = withRamp(hand(settings(), 1), "greens");
    expect(greens.colors).toEqual(classColors("greens", 4).with(1, RED));
    expect(changedByHand(greens)).toEqual([false, true, false, false]);
    const more = withCount(greens, 6);
    expect(more.lost).toEqual([]);
    expect(more.settings).toMatchObject({
      classes: 6,
      colors: classColors("greens", 6).with(1, RED),
    });
    expect(withoutHandColors(greens).colors).toEqual(classColors("greens", 4));
  });

  it("are told when their class goes", () => {
    const { settings: less, lost } = withCount(hand(settings(), 2), 2);
    expect(lost).toEqual([RED]);
    expect(less.colors).toEqual(classColors("blues", 2));
  });
});

describe("typed edges", () => {
  it("start from the present ones that are drawn", () => {
    const skewed = hand(settings({ breaks: [0, 0, 5] }), 3);
    const { settings: own, lost } = toOwn(skewed);
    expect(own).toMatchObject({ method: "own", classes: 3, breaks: [0, 5] });
    expect(own.colors).toEqual(classColors("blues", 3).with(2, RED));
    expect(lost).toEqual([]);
    // Without statistics there is still one to change.
    expect(toOwn(settings({ breaks: [] })).settings).toMatchObject({ classes: 2, breaks: [0] });
    expect(toOwn(settings({ smooth: [] })).settings).toMatchObject({ classes: 2, smooth: [0, 1] });
  });

  it("start as numbers a person would write, unless two would be the same", () => {
    const start = (breaks: number[]) => toOwn(settings({ breaks })).settings.breaks;
    expect(start([100 / 3, 26.900000000000002, 200 / 3])).toEqual([33.3333, 66.6667]);
    expect(start([12345678, 23456789.123])).toEqual([12345678, 23456800]);
    expect(start([1.00000001, 1.00000002])).toEqual([1.00000001, 1.00000002]);
  });

  it("take one more in its place, and one less", () => {
    const own = hand(settings({ method: "own" }), 1);
    const more = addPoint(own, 15).settings;
    expect(more).toMatchObject({ classes: 5, breaks: [10, 15, 20, 30] });
    expect(changedByHand(more)).toEqual([false, true, false, false, false]);
    expect(addPoint(own, -5).settings.breaks).toEqual([-5, 10, 20, 30]);
    expect(addPoint(own, 99).settings.breaks).toEqual([10, 20, 30, 99]);
    // The two classes at the edge become one, which keeps the colour that was changed by hand.
    for (const at of [0, 1]) {
      const less = removePoint(own, at);
      expect(less.lost).toEqual([]);
      expect(less.settings.classes).toBe(3);
      expect(less.settings.colors.filter((color) => color === RED)).toHaveLength(1);
    }
    expect(removePoint(hand(own, 2, "#00ff00"), 1).lost).toEqual(["#00ff00"]);
  });

  it("are read as people write numbers", () => {
    const value = (text: string) => {
      const read = readTyped(text);
      return "value" in read ? read.value : null;
    };
    expect(value("12,5")).toBe(12.5);
    expect(value(" 12.5 ")).toBe(12.5);
    expect(value("-0,125")).toBe(-0.125);
    expect(value("−3")).toBe(-3);
    expect(value("0,125")).toBe(0.125);
    expect(value("1 234 567,8")).toBe(1234567.8);
    expect(value("1\u202f234")).toBe(1234);
    expect(value("1,234,567.8")).toBe(1234567.8);
    expect(value("1.234.567,8")).toBe(1234567.8);
    expect(value("1.234,5")).toBe(1234.5);
    expect(value("1e6")).toBe(1e6);
    for (const text of ["", "abc", "-", "1,2,3", "1..2", "1e999", "0x10", "Infinity"])
      expect([text, value(text)]).toEqual([text, null]);
    // A comma that could be either is asked about, never guessed.
    expect(readTyped("1,234")).toEqual({
      problem: "Write 1234 or 1.234: the comma could mean both.",
    });
  });

  it("have to rise, which is said where it is typed", () => {
    expect(readPoints(["1", "2,5", "3"], null)).toEqual({
      values: [1, 2.5, 3],
      problems: [null, null, null],
    });
    expect(readPoints(["1", "9", "3"], 1)).toEqual({
      values: null,
      problems: [null, "Must be less than 3, the next one.", null],
    });
    expect(readPoints(["1", "1", "3"], 1).problems[1]).toBe("Must be more than 1, the one before.");
    expect(readPoints(["1", "", "3"], 1)).toEqual({
      values: null,
      problems: [null, "Type a number.", null],
    });
  });
});

describe("another number of typed classes", () => {
  const own = (breaks: number[], more: Partial<GraduatedSettings> = {}): GraduatedSettings => ({
    attribute: "pop",
    method: "own",
    classes: breaks.length + 1,
    ramp: "blues",
    breaks,
    colors: classColors("blues", breaks.length + 1),
    noDataColor: "#d1d5db",
    ...more,
  });

  it("goes on at the top end in the last step, the typed ones as they are", () => {
    const { settings } = withOwnCount(own([70, 300]), 5, 5000);
    expect(settings.breaks).toEqual([70, 300, 530, 760]);
    expect(settings).toMatchObject({ classes: 5, colors: classColors("blues", 5) });
    expect(withOwnCount(own([0.1, 0.2]), 4).settings.breaks).toEqual([0.1, 0.2, 0.3]);
    expect(withOwnCount(own([5]), 3).settings.breaks).toEqual([5, 10]);
    expect(withOwnCount(own([0]), 3).settings.breaks).toEqual([0, 1]);
  });

  it("takes smaller steps where the data ends before, and always rises", () => {
    expect(withOwnCount(own([70, 300]), 5, 650).settings.breaks).toEqual([70, 300, 410, 520]);
    expect(withOwnCount(own([70, 300]), 4, 200).settings.breaks).toEqual([70, 300, 530]);
    for (const max of [300.0001, 301, 1e9]) {
      const { breaks } = withOwnCount(own([70, 300]), 10, max).settings;
      expect(breaks).toHaveLength(9);
      expect(breaks.every((at, index) => index === 0 || at > (breaks[index - 1] ?? 0))).toBe(true);
    }
  });

  it("takes edges off the top end, and names a changed colour that goes", () => {
    const colors = classColors("blues", 4).with(2, "#111111").with(3, "#222222");
    const { settings, lost } = withOwnCount(own([1, 2, 3], { colors }), 2);
    expect(settings.breaks).toEqual([1]);
    expect(settings.colors).toHaveLength(2);
    expect(lost).toContain("#222222");
  });

  it("does the same with the values of a smooth colour", () => {
    const smooth = own([], { smooth: [0, 10, 20], colors: classColors("blues", 3), classes: 3 });
    expect(withOwnCount(smooth, 4, 20).settings.smooth).toEqual([0, 10, 20, 30]);
    expect(withOwnCount(smooth, 2, 20).settings.smooth).toEqual([0, 10]);
  });
});

describe("a smooth colour", () => {
  it("has a value for each colour: the ends of the data and the edges between", () => {
    const smooth = withSmooth(settings(), true, 0);
    expect(smooth.smooth).toEqual([0, 10, 20, 30]);
    expect(classesToAsk(smooth)).toBe(3);
    expect(withStatistics(smooth, { min: 0, max: 99, breaks: [33, 66] }).smooth).toEqual([
      0, 33, 66, 99,
    ]);
    const two = withSmooth(settings({ breaks: [5] }), true, 0);
    expect(classesToAsk(two)).toBe(2);
    expect(withStatistics(two, { min: 0, max: 9, breaks: [4] }).smooth).toEqual([0, 9]);
    // Without the smallest value, as far below the first edge as the second is above it.
    expect(withSmooth(settings(), true).smooth?.[0]).toBe(0);
    expect(withSmooth(settings(), true, 15).smooth?.[0]).toBe(0);
  });

  it("goes back to steps with the same edges, and without a trace in the model", () => {
    const back = withSmooth(withSmooth(settings(), true, 0), false);
    expect(back).toEqual(settings());
    expect("smooth" in back).toBe(false);
  });

  it("is written in the form that the legend draws as a gradient", () => {
    const smooth = settings({ smooth: [0, 10, 10, 30] });
    const [a, b, , d] = smooth.colors;
    const color = mainColor(drawn(smooth));
    expect(color).toEqual([
      "case",
      ["==", ["get", "pop"], null],
      "#d1d5db",
      ["interpolate", ["linear"], ["to-number", ["get", "pop"]], 0, a, 10, b, 30, d],
    ]);
    const layers = [{ id: "circle", type: "circle", paint: { "circle-color": color } }];
    const legend = deriveLegend({ layers: layers as StyleLayer[], locale: "en" });
    expect(legend?.blocks[0]).toMatchObject({
      kind: "gradient",
      heading: "pop",
      gradient: { from: "0", to: "30", stops: [{ at: 0 }, { at: 1 / 3 }, { at: 1 }] },
    });
    expect(legend?.blocks[1]).toMatchObject({ rows: [{ key: "nodata" }] });
    const style = {
      version: 8,
      sources: { "karta:t": { type: "vector", tiles: ["http://localhost/{z}/{x}/{y}"] } },
      layers: previewLayers("t", layers as StyleLayer[]),
    };
    expect(validateStyleMin(style)).toEqual([]);
    // Before its values are there, one colour.
    expect(
      (mainColor(drawn(settings({ smooth: [], colors: smooth.colors }))) as unknown[])[3],
    ).toBe(smooth.colors[0]);
  });

  it("is kept in the model, and named when only its layers are left", () => {
    const model = modelOf(drawn(settings({ method: "own", smooth: [0, 1, 2, 3] })));
    const spec = modelToSpec(model, "point");
    expect(readModel(spec.metadata)).toEqual(model);
    expect(jsonOnlyReasons(withoutModel(spec), "point")).toEqual([
      "This style has smooth colours, which the visual editor can't read back from JSON.",
    ]);
    const broken = { ...model, drawings: [drawn(settings({ smooth: ["1"] as never }))] };
    expect(readModel({ "karta:editor": broken })).toBeNull();
  });
});

describe("fifty categories", () => {
  const lab = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((at) => {
      const c = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return [
      0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
      1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
    ];
  };
  const closest = (count: number) => {
    const all = Array.from({ length: count }, (_, index) => lab(categoryColor(index)));
    return Math.min(
      ...all.flatMap((a, i) =>
        all.slice(0, i).map((b) => Math.hypot(...a.map((x, k) => x - (b[k] as number)))),
      ),
    );
  };

  it("have colours no closer than the closest of the first ten", () => {
    expect(new Set(Array.from({ length: 50 }, (_, index) => categoryColor(index))).size).toBe(50);
    expect(closest(50)).toBeCloseTo(closest(10), 10);
  });

  it("stop before long texts make the style too large to save", () => {
    const values = (length: number) =>
      Array.from({ length: 50 }, (_, index) => ({ value: `${index}`.padEnd(length, "x") }));
    expect(categoriesFromValues(values(20), categoryColor, 50)).toHaveLength(50);
    expect(categoriesFromValues(values(1000), categoryColor, 50)).toHaveLength(12);
  });

  it("have a legend with every row and the others", () => {
    const categories = categoriesFromValues(
      Array.from({ length: 50 }, (_, index) => ({ value: `v${index}` })),
      categoryColor,
      50,
    );
    const color = mainColor({
      ...defaultDrawing("point"),
      kind: "categorized",
      categorized: { attribute: "kind", categories, otherColor: "#9ca3af" },
    });
    const layers = [{ id: "circle", type: "circle", paint: { "circle-color": color } }];
    const [block] = deriveLegend({ layers: layers as StyleLayer[] })?.blocks ?? [];
    expect(block?.kind === "rows" && block.rows).toHaveLength(51);
  });
});

it("keeps the top class's colour on top when the number of classes changes", () => {
  const hand = ["#111111", "#222222", "#333333", "#444444"];
  const four = settings({ classes: 4, colors: hand, breaks: [1, 2, 3] });
  const more = withCount(four, 6);
  const usual = classColors(four.ramp, 6);
  expect(more.settings.colors).toEqual([...hand.slice(0, 3), usual[3], usual[4], "#444444"]);
  expect(more.lost).toEqual([]);
  const less = withCount(four, 3);
  expect(less.settings.colors).toEqual(["#111111", "#222222", "#444444"]);
  expect(less.lost).toEqual(["#333333"]);
});
