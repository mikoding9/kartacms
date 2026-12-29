import type { ErrorDoc } from "./types.js";

/** What every route that changes a layer's data answers for a made one (D-253). */
export const madeByRecipe: ErrorDoc = {
  status: 409,
  code: "layer_has_recipe",
  when: "The layer is made from other layers, so the change would be lost the next time.",
};
