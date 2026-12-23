/** The request-filter compiler (D-162): one SQL condition on the alias `t`. */
import type { RowRule } from "@karta/job-types/row-rule";
import type { SQL } from "drizzle-orm";
import { compileRowRule, type RuleLayer } from "../permissions/compile.js";
import type { FilterNode } from "./types.js";

export function compileFilter(filter: FilterNode, layer: RuleLayer): SQL {
  return compileRowRule(filter as RowRule, layer);
}
