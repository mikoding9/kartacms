/** The `filter` parameter (D-162, D-163), checked against the layer. */
import type { ParsedCrs } from "../data/crs.js";
import { ParamError, type ParamLayer } from "../data/params.js";
import type { FilterLang, FilterNode } from "./types.js";

/** Throws `ParamError` for anything that does not parse, does not fit the layer or is over a limit. */
export function parseFilter(
  _layer: ParamLayer,
  _text: string,
  _options: { lang: FilterLang; crs: ParsedCrs },
): FilterNode {
  throw new ParamError("Filters are not available yet.");
}
