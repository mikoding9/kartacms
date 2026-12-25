import { describe, expect, it } from "vitest";
import { accentCss, contrast, heroColour, shades } from "./accent.ts";

const STEPS = ["00", "33", "66", "99", "cc", "ff"];
const EVERY = [
  ...STEPS.flatMap((r) => STEPS.flatMap((g) => STEPS.map((b) => `#${r}${g}${b}`))),
  "#fffbe0",
  "#3f4a2a",
  "#767676",
  "#777777",
];

describe("the owner's colour (D-199)", () => {
  it.each([
    ["light", false, "#ffffff", "#f1e9da"],
    ["dark", true, "#271f19", "#1e1813"],
  ] as const)("can be read whatever it is, in %s", (_, dark, surface, ground) => {
    for (const accent of EVERY) {
      const s = shades(accent, dark);
      const of = (a: string, b: string) => contrast(s[a] ?? a, s[b] ?? b);
      const label = `${accent} ${JSON.stringify(s)}`;
      expect(of("primary-600", surface), label).toBeGreaterThanOrEqual(3);
      expect(of("primary-600", "on-primary"), label).toBeGreaterThanOrEqual(4.5);
      expect(of("primary-700", surface), label).toBeGreaterThanOrEqual(4.5);
      expect(of("primary-700", "on-primary"), label).toBeGreaterThanOrEqual(4.5);
      for (const under of [surface, ground]) {
        expect(of("link", under), label).toBeGreaterThanOrEqual(4.5);
        expect(of("link-strong", under), label).toBeGreaterThanOrEqual(4.5);
      }
      expect(of("primary-200", surface), label).toBeGreaterThanOrEqual(1.45);
      expect(of("primary-300", surface), label).toBeGreaterThanOrEqual(1.95);
      expect(of("primary-800", "primary-50"), label).toBeGreaterThanOrEqual(7);
      expect(contrast(heroColour(accent), "#ffffff"), label).toBeGreaterThanOrEqual(7);
    }
  });

  it("leaves a colour that can be read as it is", () => {
    expect(shades("#0b5cad", false)["primary-600"]).toBe("#0b5cad");
    expect(shades("#ffd400", true)["primary-600"]).toBe("#ffd400");
    expect(accentCss("#0b5cad")).toContain("--color-primary-600:#0b5cad");
  });
});
