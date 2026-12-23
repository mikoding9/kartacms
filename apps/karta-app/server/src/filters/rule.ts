/**
 * What `validateRowRule` lets through in a request's rule (D-163) and
 * PostgreSQL would refuse: NUL characters, lone surrogates, a time offset or an
 * hour out of range. The item API and exports check the same.
 */
import type { RowRule, RowRuleError } from "@karta/job-types/row-rule";
import { attributeValue, ParamError } from "../data/params.js";
import type { LayerAttribute } from "../db/schema.js";

/** The first problem of a valid rule's constants, with its path. */
export function constantProblem(
  rule: RowRule,
  attributes: readonly LayerAttribute[],
  path = "",
): RowRuleError | undefined {
  const at = (key: string) => (path ? `${path}.${key}` : key);
  const group = (key: "all" | "any", rules: readonly RowRule[]) => {
    for (const [i, r] of rules.entries()) {
      const problem = constantProblem(r, attributes, `${at(key)}[${i}]`);
      if (problem) return problem;
    }
    return undefined;
  };
  if ("all" in rule) return group("all", rule.all);
  if ("any" in rule) return group("any", rule.any);
  if ("not" in rule) return constantProblem(rule.not, attributes, at("not"));
  if (rule.op === "intersects") return undefined;
  const attribute = attributes.find((a) => a.name === rule.attr);
  if (!attribute) return undefined;
  const check = (value: unknown, where: string): RowRuleError | undefined => {
    if (typeof value !== "string") return undefined;
    try {
      attributeValue(attribute, value);
      return undefined;
    } catch (e) {
      if (e instanceof ParamError) return { path: where, message: `is refused: ${e.message}` };
      throw e;
    }
  };
  if ("values" in rule) {
    for (const [i, value] of rule.values.entries()) {
      const problem = check(value, `${at("values")}[${i}]`);
      if (problem) return problem;
    }
  }
  return "value" in rule ? check(rule.value, at("value")) : undefined;
}
