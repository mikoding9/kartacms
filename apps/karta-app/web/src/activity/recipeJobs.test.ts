import { describe, expect, it } from "vitest";
import { recipeResultText } from "./shared.tsx";

describe("the result of a recipe_run job (D-253)", () => {
  it("says how many features the layer has, and what was repaired", () => {
    expect(recipeResultText({ step_counts: [1284, 612, 97], repaired: 0 })).toBe(
      "Made 97 features",
    );
    expect(recipeResultText({ step_counts: [3, 1], repaired: 2 })).toBe(
      "Made 1 feature, and repaired 2 invalid shapes",
    );
  });

  it("says nothing of a result it doesn't know", () => {
    expect(recipeResultText(null)).toBeNull();
    expect(recipeResultText({ step_counts: [] })).toBeNull();
  });
});
