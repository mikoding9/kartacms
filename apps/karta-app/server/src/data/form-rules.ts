/**
 * The rules a layer's fields have for editing (D-180), as SQL on the row `t`. The
 * same conditions judge a row being written and find the rows that already break
 * one, so PostgreSQL compares the values as it stores them: exact numbers, and
 * moments whatever their time zone.
 *
 * They are checks of input, not constraints: loading a file and restoring an edit
 * (D-181) don't ask them.
 */
import {
  type FieldRuleName,
  type FieldRules,
  fittingRules,
  ruleMessage,
} from "@karta/job-types/form-rules";
import { attributeKind } from "@karta/job-types/row-rule";
import { type SQL, sql } from "drizzle-orm";
import type { LayerAttribute, LayerField } from "../db/schema.js";
import { ApiError } from "../errors.js";
import { compileFilter } from "../filters/compile.js";
import type { FilterNode } from "../filters/types.js";
import type { RuleLayer } from "../permissions/compile.js";

export interface RuledField {
  attribute: LayerAttribute;
  label: string;
  rules: FieldRules;
}

/** One rule of one field; `broken` is true for a row that breaks it, else false or null. */
export interface RuleTest {
  field: RuledField;
  rule: FieldRuleName;
  broken: SQL;
}

type RulesLayer = RuleLayer & { fields: readonly LayerField[] };

/**
 * The fields with rules that hold now: the attribute is there and has a type they
 * suit. The feature id is never written, so rules it had before it became the id
 * are ignored.
 */
export function ruledFields(layer: RulesLayer, idColumn: string | undefined): RuledField[] {
  const attributes = new Map(layer.attributes.map((a) => [a.name, a]));
  return layer.fields.flatMap(({ name, label, rules }) => {
    const attribute = attributes.get(name);
    if (!attribute || name === idColumn || name === layer.geometryColumn) return [];
    const fits = fittingRules(attribute.type, rules);
    return fits ? [{ attribute, label: label ?? name, rules: fits }] : [];
  });
}

export function ruleTests(layer: RuleLayer, fields: readonly RuledField[]): RuleTest[] {
  return fields.flatMap((field) => {
    const { attribute, rules } = field;
    const attr = attribute.name;
    const column = sql`t.${sql.identifier(attr)}`;
    const isText = attributeKind(attribute.type) === "text";
    const compiled = (node: FilterNode) => compileFilter(node, layer);
    const tests: RuleTest[] = [];
    const add = (rule: FieldRuleName, broken: SQL) => tests.push({ field, rule, broken });
    if (rules.required) {
      add(
        "required",
        isText ? sql`(${column} is null or ${column}::text = '')` : sql`(${column} is null)`,
      );
    }
    if (rules.choices) {
      const values = rules.choices.map((choice) => String(choice.value));
      add(
        "choices",
        isText
          ? sql`(${column}::text <> '' and not (${column}::text = any(${sql.param(values)}::text[])))`
          : compiled({ op: "not_in", attr, values } as FilterNode),
      );
    }
    for (const [rule, operator] of [
      ["min", "lt"],
      ["max", "gt"],
    ] as const) {
      const value = rules[rule];
      if (value !== undefined) {
        add(rule, compiled({ op: "compare", attr, operator, value: String(value) }));
      }
    }
    if (rules.maxLength !== undefined) {
      add("maxLength", sql`(char_length(${column}::text) > ${rules.maxLength}::integer)`);
    }
    return tests;
  });
}

/** Whether the row `t` breaks a rule of its layer; false without rules. */
export function breaksRuleSql(layer: RulesLayer, idColumn: string | undefined): SQL {
  const tests = ruleTests(layer, ruledFields(layer, idColumn));
  if (tests.length === 0) return sql`false`;
  return sql`(${sql.join(
    tests.map((test) => test.broken),
    sql` or `,
  )})`;
}

/**
 * The positions in `tests` of those the row `t` breaks, as an integer array.
 * `asked` says whether a test counts for this write.
 */
export function brokenTestsSql(
  tests: readonly RuleTest[],
  asked: (test: RuleTest) => SQL = () => sql`true`,
): SQL {
  if (tests.length === 0) return sql`'{}'::integer[]`;
  const cases = tests.map(
    (test, i) => sql`case when ${test.broken} and ${asked(test)} then ${i}::integer end`,
  );
  return sql`array_remove(array[${sql.join(cases, sql`, `)}]::integer[], null)`;
}

/** Whether a column of the new row `t` differs from its old value, `before`. */
export function changedSql(attribute: LayerAttribute, before: SQL): SQL {
  const column = sql`t.${sql.identifier(attribute.name)}`;
  const kind = attributeKind(attribute.type);
  // json has no equality, and citext would call another case the same.
  return kind === "text" || kind === "other"
    ? sql`(${column}::text is distinct from ${before}::text)`
    : sql`(${column} is distinct from ${before})`;
}

/** The values of a new feature: the defaults, then what the request says, null too. */
export function withDefaults(
  fields: readonly RuledField[],
  properties: Record<string, unknown>,
): Record<string, unknown> {
  const defaults = fields.flatMap(({ attribute, rules }) =>
    rules.default === undefined || Object.hasOwn(properties, attribute.name)
      ? []
      : [[attribute.name, rules.default] as const],
  );
  return { ...properties, ...Object.fromEntries(defaults) };
}

export interface RuleProblem {
  field: string;
  rule: FieldRuleName;
  message: string;
}

/** The 422 for a write that breaks these rules: all of them at once. */
export function rulesBroken(broken: readonly RuleTest[]): ApiError {
  const problems = broken.map(
    ({ field, rule }): RuleProblem => ({
      field: field.attribute.name,
      rule,
      message: ruleMessage(field.attribute.type, field.rules, rule),
    }),
  );
  const text = broken
    .map(({ field }, i) => `“${field.label}”: ${problems[i]?.message}`)
    .slice(0, 5)
    .join(" ");
  const more = problems.length > 5 ? ` And ${problems.length - 5} more.` : "";
  return new ApiError(422, "rules_broken", `${text}${more}`, { problems });
}
