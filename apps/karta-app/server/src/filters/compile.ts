/**
 * The request-filter compiler (D-162): one SQL condition on the alias `t`, by
 * the row-rule walker, plus the conditions only a request may use. As there,
 * names are quoted identifiers and every constant is a bound parameter.
 */
import type { RowRule } from "@karta/job-types/row-rule";
import { type SQL, sql } from "drizzle-orm";
import { bboxSql, type GeometryColumn, geometryMeetsSql } from "../data/geometry-sql.js";
import {
  type ConditionParts,
  compileConditions,
  RowRuleCompileError,
  type RuleLayer,
} from "../permissions/compile.js";
import type { FilterNode } from "./types.js";

export function compileFilter(filter: FilterNode, layer: RuleLayer): SQL {
  return compileConditions(filter as RowRule, layer, (node, parts) =>
    condition(node as FilterNode, layer, parts),
  );
}

/** A condition outside the row-rule language; undefined for the rest. */
function condition(node: FilterNode, layer: RuleLayer, parts: ConditionParts): SQL | undefined {
  if (!("op" in node)) return undefined;
  switch (node.op) {
    case "constant":
      return node.value ? sql`true` : sql`false`;
    case "compare":
      return parts.compare(node.attr, node.operator, node.value);
    case "like": {
      const { ref, kind } = parts.column(node.attr);
      if (kind !== "text") throw new RowRuleCompileError("“like” needs a text attribute.");
      // As text: a padded character(n) loses its padding, and citext its case folding.
      return sql`(${ref}::text like ${node.pattern}::text)`;
    }
    case "geometry_is_null":
      return sql`(${geometryOf(layer).geom} is null)`;
    case "meets":
      return geometryMeetsSql(geometryOf(layer), node.geometry, node.crs);
    case "meets_box":
      return bboxSql(geometryOf(layer), node);
    default:
      return undefined;
  }
}

function geometryOf({ geometryColumn, srid }: RuleLayer): GeometryColumn {
  if (!geometryColumn || !srid) throw new RowRuleCompileError("The layer has no geometry.");
  return { geom: sql`t.${sql.identifier(geometryColumn)}`, srid };
}
