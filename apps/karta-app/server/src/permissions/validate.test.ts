/**
 * The shared row-rule validator never throws on unexpected input (D-113):
 * operators are looked up as own keys, so names of Object.prototype members
 * are unknown operators, not a crash.
 */
import { validateRowRule } from "@karta/job-types/row-rule";
import { describe, expect, it } from "vitest";

const columns = [
  { name: "id", type: "integer" },
  { name: "name", type: "text" },
];

describe("validateRowRule with Object.prototype names", () => {
  it.each(["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"])(
    "refuses %s as an unknown operator",
    (op) => {
      const rule = JSON.parse(`{"attr":"id","op":${JSON.stringify(op)},"value":1}`);
      const result = validateRowRule(rule, columns);
      expect(result.ok).toBe(false);
      if (!result.ok)
        expect(result.errors).toEqual([{ path: "op", message: "is not a known operator" }]);
    },
  );

  it("refuses them nested in a group, without throwing", () => {
    const rule = JSON.parse(
      '{"all":[{"attr":"id","op":"eq","value":1},{"any":[{"attr":"name","op":"constructor","value":"x"}]}]}',
    );
    const result = validateRowRule(rule, columns);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toEqual([
        { path: "all[1].any[0].op", message: "is not a known operator" },
      ]);
    }
  });

  it("does not read groups or values from the prototype", () => {
    const inherited = Object.create({ value: 1 }) as Record<string, unknown>;
    inherited.attr = "id";
    inherited.op = "eq";
    const result = validateRowRule(inherited, columns);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors).toEqual([{ path: "value", message: "is required" }]);

    const group = Object.create({ all: [{ attr: "id", op: "eq", value: 1 }] });
    expect(validateRowRule(group, columns).ok).toBe(false);
  });
});
