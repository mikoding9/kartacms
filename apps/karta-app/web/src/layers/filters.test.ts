import type { RowRule } from "@karta/job-types/row-rule";
import { describe, expect, it } from "vitest";
import {
  type Chip,
  chipOpLabel,
  chipOps,
  conditionCount,
  type Filters,
  filterRule,
  filtersOf,
  newChip,
  renameInFilters,
  ruleAttributes,
} from "./filters.ts";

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
      "is at least",
      "is less than",
      "is at most",
      "is between",
      ...empty,
    ]);
    expect(words("date")).toEqual([
      "is",
      "is not",
      "is after",
      "is on or after",
      "is before",
      "is on or before",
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

describe("a stored rule as chips (D-175)", () => {
  it.each<[string, Chip[], Filters["match"]]>([
    ["one condition", [chip("name", "contains", "a, b")], "all"],
    ["a list", [chip("name", "in", "a, b")], "all"],
    ["a range", [chip("n", "between", "1", "5")], "all"],
    [
      "several",
      [
        chip("n", "between", "-1.5", "5"),
        chip("open", "eq", "false"),
        chip("day", "gt", "2024-02-29"),
        chip("local", "lt", "2024-02-29T10:00"),
        chip("seen", "eq", "2024-02-29T10:00:05"),
        chip("tags", "is_null"),
      ],
      "any",
    ],
  ])("reads %s back", (_name, chips, match) => {
    const { rule } = make(chips, match);
    const read = filtersOf(rule as RowRule, attributes);
    expect(read?.chips.map(({ id: _id, ...rest }) => rest)).toEqual(
      chips.map(({ id: _id, ...rest }) => rest),
    );
    expect(filterRule(read as Filters, attributes).rule).toEqual(rule);
    expect(conditionCount(rule as RowRule, attributes)).toBe(chips.length);
  });

  it("says at least and at most with a chip each (D-229)", () => {
    for (const op of ["ge", "le"] as const) {
      const rule: RowRule = { attr: "n", op, value: 3 };
      const filters = filtersOf(rule, attributes);
      expect(filters?.chips).toMatchObject([{ attr: "n", op, value: "3" }]);
      expect(filterRule(filters as Filters, attributes).rule).toEqual(rule);
    }
  });

  it.each<[string, RowRule, number]>([
    ["not", { not: { attr: "n", op: "eq", value: 1 } }, 1],
    ["an operator without a chip", { attr: "n", op: "not_in", values: [1] }, 1],
    ["a value with a comma", { attr: "name", op: "in", values: ["a, b", "c"] }, 1],
    [
      "nested groups",
      {
        all: [
          {
            any: [
              { attr: "n", op: "eq", value: 1 },
              { attr: "n", op: "eq", value: 2 },
            ],
          },
          { attr: "open", op: "eq", value: true },
        ],
      },
      3,
    ],
  ])("can't say %s, but counts it", (_name, rule, count) => {
    expect(filtersOf(rule, attributes)).toBeNull();
    expect(conditionCount(rule, attributes)).toBe(count);
  });

  it("keeps a chip on an attribute that is gone, which says so", () => {
    const rule: RowRule = {
      all: [
        { attr: "gone", op: "eq", value: "x" },
        { attr: "n", op: "eq", value: 1 },
      ],
    };
    const filters = filtersOf(rule, attributes) as Filters;
    expect(filters.chips.map((item) => item.attr)).toEqual(["gone", "n"]);
    const { errors } = filterRule(filters, attributes);
    expect([...errors.keys()]).toEqual([filters.chips[0]?.id]);
    expect(ruleAttributes(rule)).toEqual(["gone", "n"]);
  });
});

describe("renameInFilters (D-178)", () => {
  it("follows a renamed field, and leaves the others", () => {
    const filters: Filters = {
      match: "any",
      chips: [chip("name", "eq", "a"), chip("n", "gt", "1")],
    };
    expect(renameInFilters(filters, "name", "title").chips.map((item) => item.attr)).toEqual([
      "title",
      "n",
    ]);
    expect(renameInFilters(filters, "gone", "x")).toBe(filters);
  });
});
