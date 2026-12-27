/**
 * A drawing's filter read back from the MapLibre filter it was written as
 * (D-229): the other way of `mapFilterExpression`, for a style whose model is
 * gone after its JSON was edited.
 *
 * The translation is not turned around by hand. Conditions are tried, each of
 * one field named in the expression, one operator and one of the values that
 * stand in it, and a rule is right only when the translation of it gives the
 * very same expression. So what is read is never a guess: a filter that the
 * form's chips could not have written, or one for a column type whose values
 * can't be found again, is not read at all, and its style stays JSON-only.
 * The text of "contains", which looks without the case of letters, comes back
 * in small letters and finds the same features.
 */
import { type MapFilterLayer, mapFilterExpression } from "@karta/job-types/map-filter";
import type { RowRule } from "@karta/job-types/row-rule";

/** Values tried for one condition; more than a chip ever writes is no chip's filter. */
const MAX_VALUES = 40;
const MAX_DEPTH = 3;

type Scalar = string | number | boolean;
const isScalar = (value: unknown): value is Scalar =>
  typeof value === "string" || typeof value === "boolean" || Number.isFinite(value);

const VALUE_OPS = ["eq", "ne", "lt", "le", "gt", "ge"] as const;
/** A time as PostgreSQL writes it, which a tile holds; the rule has it in ISO form. */
const PG_TIME = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)(\+00)?$/;

/** What stands in an expression: the fields it reads, its values and its lists of values. */
function partsOf(expression: unknown, layer: MapFilterLayer) {
  const fields = new Set<string>();
  const scalars = new Set<Scalar>();
  const lists: Scalar[][] = [];
  const walk = (node: unknown, first: boolean): void => {
    if (!Array.isArray(node)) {
      // An operator's name is no value.
      if (!first && isScalar(node)) scalars.add(node);
      return;
    }
    const [op, value] = node;
    if (op === "get" && node.length === 2 && typeof value === "string") fields.add(value);
    else if (op === "id" && node.length === 1 && layer.primaryKey) fields.add(layer.primaryKey);
    else if (op === "literal" && Array.isArray(value)) {
      if (value.every(isScalar)) {
        lists.push(value);
        for (const item of value) scalars.add(item);
      }
    } else {
      for (const [index, item] of node.entries()) walk(item, index === 0);
    }
  };
  walk(expression, false);
  const numbers = [...scalars].filter((value) => typeof value === "number");
  // A real is written as the two numbers it lies between.
  for (const a of numbers) for (const b of numbers) if (a < b) scalars.add((a + b) / 2);
  for (const value of [...scalars]) {
    const time = typeof value === "string" ? PG_TIME.exec(value) : null;
    if (time) scalars.add(`${time[1]}T${time[2]}${time[3] ? "Z" : ""}`);
  }
  return { fields: [...fields], scalars: [...scalars], lists };
}

/** The rule that is written as this filter for this layer; null when the form writes no such filter. */
export function ruleFromExpression(expression: unknown, layer: MapFilterLayer): RowRule | null {
  const read = (node: unknown, depth: number): RowRule | null => {
    const target = JSON.stringify(node);
    const fits = (rule: RowRule) => {
      const made = mapFilterExpression(rule, layer);
      return made.ok && JSON.stringify(made.expression) === target;
    };
    const { fields, scalars, lists } = partsOf(node, layer);
    const [attr] = fields;
    if (attr !== undefined && fields.length === 1 && scalars.length <= MAX_VALUES) {
      const tried: unknown[] = [
        { attr, op: "is_null" },
        { attr, op: "not_null" },
        ...scalars.flatMap((value) => [
          ...VALUE_OPS.map((op) => ({ attr, op, value })),
          ...(typeof value === "string" ? [{ attr, op: "contains", value }] : []),
        ]),
        ...lists.flatMap((values) => [
          { attr, op: "in", values },
          { attr, op: "not_in", values },
        ]),
      ];
      const found = (tried as RowRule[]).find(fits);
      if (found) return found;
    }
    // Several chips, all of them or any of them; "between" is two conditions in one.
    if (!Array.isArray(node) || node.length < 3 || depth >= MAX_DEPTH) return null;
    const [op, ...rest] = node;
    if (op !== "all" && op !== "any") return null;
    const parts: RowRule[] = [];
    for (const item of rest) {
      const part = read(item, depth + 1);
      if (!part) return null;
      parts.push(part);
    }
    const [first, ...others] = parts;
    if (!first) return null;
    const rule: RowRule = op === "all" ? { all: [first, ...others] } : { any: [first, ...others] };
    return fits(rule) ? rule : null;
  };
  return read(expression, 0);
}
