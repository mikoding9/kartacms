/** The rules' own checks (D-180), in the package both sides share; SQL is in the integration test. */
import {
  brokenRules,
  choiceOf,
  exactNumber,
  type FieldRules,
  fittingRules,
  labelledChoices,
  ruleMessage,
  rulesProblem,
  surelyBroken,
} from "@karta/job-types/form-rules";
import { describe, expect, it } from "vitest";
import { withDefaults } from "./form-rules.js";

const BIG = "9007199254740993";

describe("which rules a field can have (D-180)", () => {
  it.each<[string, FieldRules]>([
    [
      "text",
      { required: true, choices: [{ value: "a", label: "A" }, { value: "b" }], default: "a" },
    ],
    ["character varying(5)", { maxLength: 3, default: "abc" }],
    ["integer", { min: 0, max: 10, default: 5 }],
    ["bigint", { choices: [{ value: BIG }, { value: "9007199254740992" }], default: BIG }],
    ["numeric(10,2)", { min: "0.10", max: 99999999.99 }],
    ["double precision", { min: 1e300 }],
    ["date", { min: "2020-01-01", max: "2020-01-01" }],
    ["timestamp without time zone", { min: "2020-01-01T10:00" }],
    ["timestamp with time zone", { min: "2020-01-01T10:00:00+02:00", max: "2020-01-01T08:00:00Z" }],
    ["boolean", { required: true, default: false }],
    ["jsonb", { required: true }],
    ["text[]", { required: true }],
  ])("%s takes %j", (type, rules) => {
    expect(rulesProblem(type, rules)).toBeUndefined();
    expect(fittingRules(type, rules)).toEqual(rules);
  });

  it.each<[string, FieldRules, string]>([
    ["text", { min: 1 }, "can't have a minimum"],
    ["boolean", { choices: [{ value: "a" }] }, "can't have a list of choices"],
    ["jsonb", { default: "x" }, "can't have a default"],
    ["integer", { min: 1.5 }, "must be a whole number"],
    ["integer", { min: "x" }, "must be a number"],
    ["smallint", { max: 32768 }, "out of the field's range"],
    ["bigint", { max: 2 ** 60 }, "send it as text"],
    ["bigint", { max: "9223372036854775808" }, "out of the field's range"],
    ["numeric(4,1)", { choices: [{ value: 1.25 }] }, "at most 1 decimals"],
    ["numeric(4,1)", { default: 1000 }, "out of the field's range"],
    ["real", { max: 1e39 }, "out of the field's range"],
    ["integer", { min: 5, max: 4 }, "minimum is above the maximum"],
    ["bigint", { min: BIG, max: "9007199254740992" }, "minimum is above the maximum"],
    ["numeric", { choices: [{ value: 1.5 }, { value: "1.50" }] }, "listed twice"],
    ["text", { choices: [] }, "is empty"],
    [
      "text",
      { choices: Array.from({ length: 201 }, (_, i) => ({ value: `${i}` })) },
      "at most 200",
    ],
    ["text", { choices: [{ value: "a", label: "x".repeat(201) }] }, "label"],
    ["text", { choices: [{ value: "" }] }, "can't be empty"],
    ["text", { choices: [{ value: "a\0" }] }, "must be text"],
    ["character varying(2)", { choices: [{ value: "abc" }] }, "longer than the field's 2"],
    ["text", { choices: [{ value: "a" }], default: "b" }, "from the list"],
    ["integer", { max: 4, default: 5 }, "must be 4 or less"],
    ["text", { maxLength: 0 }, "from 1 to"],
    ["date", { min: "2020-02-30" }, "must be a date"],
    ["date", { min: "2020-02-01T10:00" }, "must be a date"],
    ["timestamp without time zone", { min: "2020-01-01T10:00Z" }, "without a time zone"],
    ["timestamp with time zone", { min: "2020-01-01T10:00" }, "with its time zone"],
    [
      "timestamp with time zone",
      { min: "2020-01-01T10:00:00.000001+02:00", max: "2020-01-01T08:00:00Z" },
      "minimum is above the maximum",
    ],
  ])("%s refuses %j", (type, rules, message) => {
    expect(rulesProblem(type, rules)).toContain(message);
  });

  it("keeps only what still fits after the field's type changed", () => {
    const rules: FieldRules = {
      required: true,
      choices: [{ value: "1" }, { value: "x" }],
      maxLength: 3,
    };
    expect(fittingRules("integer", rules)).toEqual({ required: true });
    expect(fittingRules("jsonb", { maxLength: 3 })).toBeUndefined();
    // Kept alone, the default would break the choices that still fit.
    expect(fittingRules("text", { choices: [{ value: "a" }], default: "b" })).toEqual({
      choices: [{ value: "a" }],
    });
  });

  it("gives a reader only the choices with a label", () => {
    expect(
      labelledChoices({ required: true, choices: [{ value: "a", label: "A" }, { value: "b" }] }),
    ).toEqual({ choices: [{ value: "a", label: "A" }] });
    expect(labelledChoices({ min: 1, choices: [{ value: 1 }] })).toBeUndefined();
  });
});

describe("values against the rules", () => {
  it("counts null and empty text as missing, which breaks only `required`", () => {
    const rules: FieldRules = { required: true, choices: [{ value: "a" }] };
    expect(brokenRules("text", rules, null)).toEqual(["required"]);
    expect(brokenRules("text", rules, "")).toEqual(["required"]);
    expect(brokenRules("text", { choices: [{ value: "a" }] }, "")).toEqual([]);
    expect(brokenRules("boolean", { required: true }, false)).toEqual([]);
    expect(brokenRules("integer", { required: true }, 0)).toEqual([]);
  });

  it("compares numbers digit by digit, and moments across time zones", () => {
    expect(brokenRules("bigint", { max: "9007199254740992" }, BIG)).toEqual(["max"]);
    expect(brokenRules("numeric", { min: "0.10000000000000000001" }, 0.1)).toEqual(["min"]);
    const zoned = { min: "2020-01-01T10:00:00+02:00" };
    expect(brokenRules("timestamp with time zone", zoned, "2020-01-01T08:00:00Z")).toEqual([]);
    expect(brokenRules("timestamp with time zone", zoned, "2020-01-01T09:59:59+02")).toEqual([
      "min",
    ]);
  });

  it("counts characters as PostgreSQL does, not UTF-16 units", () => {
    expect(brokenRules("text", { maxLength: 2 }, "🌍🌍")).toEqual([]);
    expect(brokenRules("text", { maxLength: 2 }, "abc")).toEqual(["maxLength"]);
  });

  it("leaves a number to the server when the column's rounding can make it fit", () => {
    const upTo5 = (type: string, value: unknown) => surelyBroken(type, { min: 0, max: 5 }, value);
    expect(upTo5("numeric(10,2)", "5.004")).toEqual([]);
    expect(upTo5("numeric(10,2)", "-0.004")).toEqual([]);
    // A half goes away from zero.
    expect(upTo5("numeric(10,2)", "5.005")).toEqual(["max"]);
    expect(upTo5("numeric(10,2)", "-0.005")).toEqual(["min"]);
    expect(upTo5("numeric(10,0)", 5.4)).toEqual([]);
    expect(upTo5("numeric(3,-1)", "4.9")).toEqual([]);
    expect(upTo5("numeric", "5.004")).toEqual(["max"]);
    expect(upTo5("integer", 6)).toEqual(["max"]);
    expect(surelyBroken("real", { max: 0.1 }, "0.1000000001")).toEqual([]);
    expect(surelyBroken("real", { max: 0.1 }, "0.1001")).toEqual(["max"]);
    expect(surelyBroken("double precision", { max: 0.1 }, "0.10000000000000000001")).toEqual([]);
    expect(surelyBroken("numeric(10,2)", { required: true }, null)).toEqual(["required"]);
  });

  it("ignores the spaces a character(n) column adds", () => {
    const rules = { required: true as const, choices: [{ value: "ab" }], maxLength: 3 };
    expect(brokenRules("character(5)", rules, "ab   ")).toEqual([]);
    expect(brokenRules("character(5)", rules, "     ")).toEqual(["required"]);
    expect(choiceOf("character(5)", rules, "ab   ")?.value).toBe("ab");
    expect(brokenRules("character varying(5)", rules, "ab   ")).toEqual(["choices", "maxLength"]);
  });

  it("finds a choice by its number, unless the number lost digits", () => {
    expect(choiceOf("numeric", { choices: [{ value: "1.50", label: "X" }] }, 1.5)?.label).toBe("X");
    expect(
      choiceOf("bigint", { choices: [{ value: "9007199254740992" }] }, 2 ** 53),
    ).toBeUndefined();
  });

  it("keeps text where a double would lose digits", () => {
    expect(exactNumber(" 1.50 ")).toBe(1.5);
    expect(exactNumber(BIG)).toBe(BIG);
    expect(exactNumber("0.12345678901234567890")).toBe("0.12345678901234567890");
    expect(exactNumber("abc")).toBe("abc");
  });

  it("words a problem to stand at its field", () => {
    expect(ruleMessage("date", { min: "2020-01-01" }, "min")).toBe("Must be 2020-01-01 or later.");
    expect(ruleMessage("text", { maxLength: 1 }, "maxLength")).toBe("Must be at most 1 character.");
  });
});

it("fills defaults for what isn't sent, and never over a null", () => {
  const field = (name: string, value: string) => ({
    attribute: { name, type: "text" },
    label: name,
    rules: { default: value },
  });
  expect(withDefaults([field("a", "x"), field("b", "y")], { b: null, c: 1 })).toEqual({
    a: "x",
    b: null,
    c: 1,
  });
});
