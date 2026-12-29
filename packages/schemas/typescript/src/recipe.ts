/** How a layer is made from other layers (D-253): recipes/recipe.schema.json. */
import type { RowRule } from "./row-rule.ts";

export type RecipeRelation = "intersects" | "within" | "contains" | "near";
export type RecipeStatOp = "count" | "sum" | "avg" | "min" | "max";

export interface RecipeTake {
  field: string;
  as: string;
}
export interface RecipeStat {
  op: RecipeStatOp;
  /** Every operation but count needs one. */
  field?: string;
  as: string;
}
interface OtherLayer {
  layer: string;
  where?: RowRule;
}
interface Related extends OtherLayer {
  relation: RecipeRelation;
  /** Metres; for near only. */
  distance?: number;
}

export type RecipeStep =
  | { tool: "filter"; where: RowRule }
  | { tool: "buffer"; distance: number }
  | ({ tool: "clip" } & OtherLayer)
  | ({ tool: "erase" } & OtherLayer)
  | ({ tool: "select"; keep: "matching" | "others" } & Related)
  | ({ tool: "join"; take?: RecipeTake[]; stats?: RecipeStat[] } & Related)
  | { tool: "dissolve"; by: string[]; stats?: RecipeStat[] };

export interface Recipe {
  version: 1;
  source: string;
  steps: RecipeStep[];
}
