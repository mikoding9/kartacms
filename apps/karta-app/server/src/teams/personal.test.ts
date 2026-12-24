import { describe, expect, it } from "vitest";
import { numbered } from "./personal.js";

describe("the name of a personal team (D-195)", () => {
  it("is the person's, numbered, and never too long", () => {
    expect(numbered(" Kim ", 1)).toBe("Kim");
    expect(numbered("Kim", 2)).toBe("Kim 2");
    expect(numbered("  ", 1)).toBe("Personal");
    expect(numbered("x".repeat(80), 1)).toHaveLength(60);
    expect(numbered("x".repeat(80), 12)).toBe(`${"x".repeat(57)} 12`);
    const flags = numbered("\u{1F33B}".repeat(40), 1);
    expect(flags.length).toBeLessThanOrEqual(60);
    expect(() => encodeURIComponent(flags)).not.toThrow();
  });
});
