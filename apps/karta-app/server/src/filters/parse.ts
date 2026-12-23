/** The `filter` parameter (D-162, D-163), checked against the layer. */
import { type RowRule, validateRowRule } from "@karta/job-types/row-rule";
import type { ParsedCrs } from "../data/crs.js";
import { ParamError, type ParamLayer } from "../data/params.js";
import { filterFromCql2 } from "./cql2-json.js";
import { parseCql2Text } from "./cql2-text.js";
import { INEXACT, inexactPath, parseSourceJson } from "./json.js";
import { constantProblem } from "./rule.js";
import type { FilterLang, FilterNode } from "./types.js";

/** Throws `ParamError` for anything that does not parse, does not fit the layer or is over a limit. */
export function parseFilter(
  layer: ParamLayer,
  text: string,
  { lang, crs }: { lang: FilterLang; crs: ParsedCrs },
): FilterNode {
  if (text.trim() === "") throw new ParamError("The filter is empty.");
  if (text.includes("\0")) throw new ParamError("The filter has a NUL character.");
  switch (lang) {
    case "cql2-text":
      return filterFromCql2(parseCql2Text(text), layer, crs);
    case "cql2-json":
      return filterFromCql2(parseSourceJson(text), layer, crs);
    case "rule":
      return ruleFilter(layer, text);
  }
}

/** A rule in the row-rule language, over every attribute but the geometry (D-163). */
function ruleFilter(layer: ParamLayer, text: string): RowRule {
  const source = parseSourceJson(text);
  const attributes = layer.attributes.filter((a) => a.name !== layer.geometryColumn);
  const check = validateRowRule(JSON.parse(text), attributes);
  const inexact = inexactPath(source);
  const problem = !check.ok
    ? check.errors[0]
    : inexact !== undefined
      ? { path: inexact, message: INEXACT }
      : constantProblem(check.rule, attributes);
  if (check.ok && !problem) return check.rule;
  const end = problem?.message.endsWith(".") ? "" : ".";
  throw new ParamError(`The filter's ${problem?.path || "rule"} ${problem?.message}${end}`);
}
