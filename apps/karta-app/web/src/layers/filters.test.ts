import { describe, expect, it } from "vitest";
import { type Chip, chipOpLabel, chipOps, type Filters, filterRule, newChip } from "./filters.ts";

const attributes = [
  { name: "name", type: "text" },
  { name: "n", type: "bigint" },
  { name: "open", type: "boolean" },
  { name: "day", type: "date" },
  { name: "local", type: "timestamp without time zone" },
  { name: "seen", type: "timestamp with time zone" },
  { name: "ref", type: "uuid" },
  { name: "tags", type: "jsonb" },
];

const chip = (attr: string, op: Chip["op"], value = "", to?: string): Chip => ({
  id: `${attr}-${op}`,
  attr,
  op,
  value,
  ...(to === undefined ? {} : { to }),
});
const make = (chips: Chip[], match: Filters["match"] = "all") =>
  filterRule({ match, chips }, attributes);
const one = (...args: Parameters<typeof chip>) => {
  const made = make([chip(...args)]);
  return [...made.errors.values()][0] ?? made.rule;
};

describe("filter chips (D-163)", () => {
  it("offers operators by type, in plain words", () => {
    const words = (kind: Parameters<typeof chipOps>[0]) =>
      chipOps(kind).map((op) => chipOpLabel(op, kind));
    const empty = ["is empty", "is not empty"];
    expect(words("text")).toEqual(["contains", "is", "is not", "is one of", ...empty]);
    expect(words("number")).toEqual([
      "is",
      "is not",
      "is one of",
      "is more than",
      "is less than",
      "is between",
      ...empty,
    ]);
    expect(words("date")).toEqual([
      "is",
      "is not",
      "is after",
      "is before",
      "is between",
      ...empty,
    ]);
    expect(words("boolean")).toEqual(["is", "is not", ...empty]);
    expect(words("uuid")).toEqual(["is", "is not", "is one of", ...empty]);
    expect(words("other")).toEqual(empty);
    expect(newChip({ name: "name", type: "text" })).toMatchObject({ op: "contains", value: "" });
  });

  it("makes one condition per chip, by the attribute's type", () => {
    expect(one("name", "contains", " berg ")).toEqual({
      attr: "name",
      op: "contains",
      value: "berg",
    });
    expect(one("name", "eq", "7")).toEqual({ attr: "name", op: "eq", value: "7" });
    expect(one("name", "in", "a, b,,")).toEqual({ attr: "name", op: "in", values: ["a", "b"] });
    expect(one("n", "gt", "-1.5")).toEqual({ attr: "n", op: "gt", value: -1.5 });
    expect(one("open", "ne", "true")).toEqual({ attr: "open", op: "ne", value: true });
    expect(one("day", "lt", "2026-01-31")).toEqual({ attr: "day", op: "lt", value: "2026-01-31" });
    expect(one("tags", "not_null")).toEqual({ attr: "tags", op: "not_null" });
    expect(one("n", "between", "1", "5")).toEqual({
      all: [
        { attr: "n", op: "ge", value: 1 },
        { attr: "n", op: "le", value: 5 },
      ],
    });
  });

  it("sends a time with a zone as the instant, and one without as typed", () => {
    expect(one("local", "gt", "2026-01-31T12:00")).toMatchObject({ value: "2026-01-31T12:00" });
    const instant = new Date(2026, 0, 31, 12, 0).toISOString().replace(".000Z", "Z");
    expect(one("seen", "gt", "2026-01-31T12:00")).toMatchObject({ value: instant });
  });

  it("combines chips with all or any, and leaves out incomplete ones", () => {
    const a = chip("n", "eq", "1");
    const b = chip("name", "is_null");
    const nothing = [
      chip("name", "contains", "  "),
      chip("name", "in", " , "),
      chip("open", "eq"),
      chip("n", "between", "1"),
      chip("n", "between", "", "1"),
    ];
    expect(make(nothing)).toEqual({ rule: null, errors: new Map(), problem: null });
    const rules = [
      { attr: "n", op: "eq", value: 1 },
      { attr: "name", op: "is_null" },
    ];
    expect(make([a, ...nothing, b]).rule).toEqual({ all: rules });
    expect(make([a, b], "any").rule).toEqual({ any: rules });
    expect(make([a, ...nothing], "any").rule).toEqual(rules[0]);
  });

  it("says why a complete chip is wrong, and leaves it out", () => {
    expect(one("n", "eq", "abc")).toBe("Value must be a number.");
    expect(one("n", "eq", "0x10")).toBe("Value must be a number.");
    expect(one("n", "in", "1, x")).toBe("“x”: Value must be a number.");
    expect(one("ref", "eq", "12")).toBe("Value must be a UUID.");
    expect(one("day", "between", "2026-01-01", "12026-01-01")).toMatch(/^Value must be a date/);
    expect(one("n", "between", "10", "9")).toBe("The first value must not be above the second.");
    expect(one("gone", "is_null")).toMatch(/“gone” is not an attribute of this layer/);
    const made = make([chip("n", "eq", "abc"), chip("name", "eq", "x")]);
    expect(made.rule).toEqual({ attr: "name", op: "eq", value: "x" });
    expect([...made.errors.keys()]).toEqual(["n-eq"]);
  });

  it("refuses a number that JSON would change, and keeps every other spelling", () => {
    const tooLong = "Value has too many digits to be matched exactly.";
    expect(one("n", "eq", "9007199254740993")).toBe(tooLong);
    expect(one("n", "eq", "0.12345678901234567890")).toBe(tooLong);
    expect(one("n", "in", "1, 9007199254740993")).toContain(tooLong);
    expect(one("n", "eq", "9007199254740991")).toMatchObject({ value: 9007199254740991 });
    for (const [text, value] of [
      ["+1.50", 1.5],
      ["-0", -0],
      [".5", 0.5],
      ["007", 7],
      ["1e3", 1000],
      ["1e21", 1e21],
      ["0.0000001", 1e-7],
    ] as const) {
      expect(one("n", "eq", text)).toMatchObject({ value });
    }
  });

  it("reports too many conditions as a problem of the whole", () => {
    const chips = Array.from({ length: 51 }, (_, i) => ({ ...chip("n", "eq", "1"), id: `c${i}` }));
    const made = make(chips);
    expect(made.rule).toBeNull();
    expect(made.problem).toMatch(/at most 50/);
  });
});
