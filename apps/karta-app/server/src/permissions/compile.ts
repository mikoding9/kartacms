/**
 * The row-rule compiler (D-084, rule 3): a valid rule becomes one SQL
 * condition on the alias `t`, to be ANDed into a query over the layer's
 * source table. The tile engine uses it now; the data service will too.
 *
 * Nothing from the rule or the catalog is written into the SQL as text:
 * attribute and geometry column names go through `sql.identifier`, every
 * constant is a bound parameter, and each parameter gets a fixed cast chosen
 * by the attribute's kind (`attributeKind`), never the stored type text.
 *
 * A null attribute never matches a comparison, `in` or `not_in`. `not` is
 * SQL's: `not (t.c = 1)` leaves null rows out too, the narrower reading.
 */
import { type AttributeKind, attributeKind, type RowRule } from "@karta/job-types/row-rule";
import { type SQL, sql } from "drizzle-orm";
import type { LayerAttribute } from "../db/schema.js";

/** What the compiler needs to know about a layer. */
export interface RuleLayer {
  attributes: readonly LayerAttribute[];
  geometryColumn: string | null;
  srid: number | null;
}

/** Thrown for a rule that does not fit the layer; a stored rule is checked before use. */
export class RowRuleCompileError extends Error {}

const COMPARE: Record<string, SQL> = {
  eq: sql.raw("="),
  ne: sql.raw("<>"),
  lt: sql.raw("<"),
  le: sql.raw("<="),
  gt: sql.raw(">"),
  ge: sql.raw(">="),
};

/** The cast of a constant compared with an attribute of this kind; fixed text only. */
const CAST: Record<Exclude<AttributeKind, "other">, { one: SQL; many: SQL }> = {
  number: { one: sql.raw("::numeric"), many: sql.raw("::numeric[]") },
  text: { one: sql.raw("::text"), many: sql.raw("::text[]") },
  boolean: { one: sql.raw("::boolean"), many: sql.raw("::boolean[]") },
  date: { one: sql.raw("::date"), many: sql.raw("::date[]") },
  timestamp: { one: sql.raw("::timestamp"), many: sql.raw("::timestamp[]") },
  timestamptz: { one: sql.raw("::timestamptz"), many: sql.raw("::timestamptz[]") },
  uuid: { one: sql.raw("::uuid"), many: sql.raw("::uuid[]") },
};

/** Compiles a rule that `validateRowRule` accepted for this layer. */
const INTEGER_TYPES = new Set(["smallint", "integer", "bigint"]);
const INTEGER_TEXT = /^[+-]?\d{1,18}$/;
const BIGINT = { one: sql.raw("::bigint"), many: sql.raw("::bigint[]") };

/** A whole number that fits a bigint, given as a number or as text. */
function isInteger(value: unknown): boolean {
  if (typeof value === "number") return Number.isSafeInteger(value);
  return typeof value === "string" && INTEGER_TEXT.test(value);
}

export function compileRowRule(rule: RowRule, layer: RuleLayer): SQL {
  const kinds = new Map(layer.attributes.map((a) => [a.name, attributeKind(a.type)]));
  const integerColumns = new Set(
    layer.attributes
      .filter((a) => INTEGER_TYPES.has(a.type.trim().toLowerCase()))
      .map((a) => a.name),
  );

  /**
   * Whole numbers against an integer column are cast to bigint, so the
   * column's own btree index can be used; numeric would prevent that.
   */
  const numberCast = (attr: string, values: readonly unknown[]) =>
    integerColumns.has(attr) && values.every(isInteger) ? BIGINT : CAST.number;

  const column = (attr: string): { ref: SQL; kind: AttributeKind } => {
    const kind = kinds.get(attr);
    if (kind === undefined) throw new RowRuleCompileError(`No attribute “${attr}” on the layer.`);
    return { ref: sql`t.${sql.identifier(attr)}`, kind };
  };

  const cast = (kind: AttributeKind, op: string) => {
    if (kind === "other")
      throw new RowRuleCompileError(`“${op}” cannot be used on this attribute.`);
    return CAST[kind];
  };

  const walk = (node: RowRule): SQL => {
    if ("all" in node) return sql`(${sql.join(node.all.map(walk), sql` and `)})`;
    if ("any" in node) return sql`(${sql.join(node.any.map(walk), sql` or `)})`;
    if ("not" in node) return sql`(not ${walk(node.not)})`;
    switch (node.op) {
      case "intersects": {
        const { geometryColumn, srid } = layer;
        if (!geometryColumn || !srid) throw new RowRuleCompileError("The layer has no geometry.");
        const area = sql`ST_SetSRID(ST_GeomFromGeoJSON(${JSON.stringify(node.geometry)}::text), 4326)`;
        const inLayerSrid = srid === 4326 ? area : sql`ST_Transform(${area}, ${srid}::integer)`;
        // A scalar subquery: the polygon is built once per statement, not per row.
        return sql`ST_Intersects(t.${sql.identifier(geometryColumn)}, (select ${inLayerSrid}))`;
      }
      case "is_null":
        return sql`(${column(node.attr).ref} is null)`;
      case "not_null":
        return sql`(${column(node.attr).ref} is not null)`;
      case "contains": {
        const { ref, kind } = column(node.attr);
        if (kind !== "text") throw new RowRuleCompileError("“contains” needs a text attribute.");
        return sql`(strpos(lower(${ref}), lower(${node.value}::text)) > 0)`;
      }
      case "in":
      case "not_in": {
        const { ref, kind } = column(node.attr);
        // One array parameter, not one per value.
        const casts = kind === "number" ? numberCast(node.attr, node.values) : cast(kind, node.op);
        const values = sql`${sql.param([...node.values])}${casts.many}`;
        return node.op === "in"
          ? sql`(${ref} = any(${values}))`
          : sql`(${ref} is not null and not (${ref} = any(${values})))`;
      }
      default: {
        const operator = Object.hasOwn(COMPARE, node.op) ? COMPARE[node.op] : undefined;
        if (!operator) throw new RowRuleCompileError("Unknown operator.");
        const { ref, kind } = column(node.attr);
        const casts = kind === "number" ? numberCast(node.attr, [node.value]) : cast(kind, node.op);
        return sql`(${ref} ${operator} ${node.value}${casts.one})`;
      }
    }
  };

  return walk(rule);
}
