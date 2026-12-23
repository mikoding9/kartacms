/**
 * JSON whose numbers keep their source text (D-162), so a bigint or a long
 * decimal is never rounded on its way to PostgreSQL. A rule needs JSON numbers
 * (D-084), so there a number that a double cannot hold is refused instead.
 */
import { ROW_RULE_LIMITS } from "@karta/job-types/row-rule";
import { ParamError } from "../data/params.js";

/** A number as written. Not a shape JSON can hold. */
export class NumberText {
  constructor(readonly text: string) {}
}

/** Parsed JSON with `NumberText` for every number; throws `ParamError`. */
export function parseSourceJson(text: string): unknown {
  try {
    // `context.source` is a JavaScript feature TypeScript's library lacks still.
    const reviver = (_key: string, value: unknown, context?: { source?: string }) =>
      typeof value === "number" ? new NumberText(context?.source ?? String(value)) : value;
    return JSON.parse(text, reviver as (key: string, value: unknown) => unknown);
  } catch (e) {
    // The reviver recurses: thousands of levels overflow the stack.
    if (e instanceof RangeError) throw new ParamError("The filter nests too deep.");
    throw new ParamError("The filter is not valid JSON.");
  }
}

/** Longest number compared digit by digit; a double's own text is far shorter. */
const MAX_DIGITS = 400;

/**
 * The digits and power of ten of a decimal, so two spellings compare. The
 * admin's chips have the same check (`decimalParts`, web/src/layers/filters.ts).
 */
function decimalParts(text: string): string | undefined {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text);
  if (!match) return undefined;
  const [, sign, whole = "", fraction = "", power = "0"] = match;
  const digits = `${whole}${fraction}`.replace(/^0+/, "");
  if (digits === "") return "0";
  const kept = digits.replace(/0+$/, "");
  return `${sign === "-" ? "-" : ""}${kept}e${Number(power) - fraction.length + digits.length - kept.length}`;
}

/** Whether a number's text and the double it parses to are the same decimal. */
export function isExactNumber(text: string): boolean {
  return (
    text.length <= MAX_DIGITS &&
    Number.isFinite(Number(text)) &&
    decimalParts(text) === decimalParts(String(Number(text)))
  );
}

/**
 * The path of the first constant in a rule that a double cannot hold, from the
 * rule's `parseSourceJson` tree. The tree is not checked otherwise: that is
 * `validateRowRule`'s.
 */
export function inexactPath(node: unknown, path = "", depth = 1): string | undefined {
  if (typeof node !== "object" || node === null || depth > ROW_RULE_LIMITS.depth) return undefined;
  const { all, any, not, value, values } = node as Record<string, unknown>;
  const at = (key: string) => (path ? `${path}.${key}` : key);
  const inexact = (v: unknown) => v instanceof NumberText && !isExactNumber(v.text);
  if (inexact(value)) return at("value");
  if (Array.isArray(values)) {
    const i = values.findIndex(inexact);
    if (i >= 0) return `${at("values")}[${i}]`;
  }
  for (const [key, list] of [["all", all] as const, ["any", any] as const]) {
    if (!Array.isArray(list)) continue;
    for (const [i, item] of list.entries()) {
      const found = inexactPath(item, `${at(key)}[${i}]`, depth + 1);
      if (found !== undefined) return found;
    }
  }
  return not === undefined ? undefined : inexactPath(not, at("not"), depth + 1);
}

export const INEXACT = "has too many digits to be matched exactly";
