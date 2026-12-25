import { describe, expect, it } from "vitest";
import { contrast, lookColors, lookStyle, mix, readable } from "./look.ts";

const of = (...args: Parameters<typeof lookStyle>) => lookStyle(...args) as Record<string, string>;

describe("a page's look (D-204)", () => {
  it("measures contrast as WCAG does", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21);
    expect(contrast("#777777", "#ffffff")).toBeCloseTo(4.48, 1);
    expect(mix("#000000", "#ffffff", 0.5)).toBe("#808080");
  });

  it("finds a text for any background, and links and buttons that can be read", () => {
    for (const background of ["#ffffff", "#0f172a", "#fde047", "#808080", "#ff0000", "#3f4a2a"]) {
      expect(contrast(readable(background), background)).toBeGreaterThanOrEqual(4.5);
      for (const accent of [undefined, "#fde047", "#0f172a", "#777777"]) {
        const style = of({ background, ...(accent ? { accent } : {}) });
        expect(contrast(style["--color-link"] ?? "", background)).toBeGreaterThanOrEqual(4.5);
        const { "--color-on-primary": on = "", "--color-primary-600": fill = "" } = style;
        expect(contrast(on, fill)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("sets nothing that the author didn't, so that the rest goes on from around it", () => {
    expect(lookStyle(undefined, { background: "#000000" })).toEqual({});
    expect(of({ radius: 20 })).toEqual({
      "--karta-panel-radius": "20px",
      "--radius-md": "12px",
      "--radius-lg": "16px",
    });
    expect(of({ padding: 8 }, {}, "block")).toEqual({ "--karta-block-padding": "8px" });
  });

  it("works its colours out with those around it", () => {
    const style = of({ opacity: 50 }, { background: "#0f172a" });
    expect(style).toEqual({ "--karta-panel-background": "rgb(15 23 42 / 50%)" });
    expect(lookColors({ background: "#0f172a" }).text).toBe("#f6f0e5");
    expect(of({ accent: "#38bdf8" }, { background: "#0f172a" }).colorScheme).toBe("dark");
  });

  it("takes no text from around that can't be read on its own background", () => {
    const night = { background: "#0f172a", text: "#e2e8f0" };
    expect(of({ background: "#fde047" }, night).color).toBe("#3b2a20");
    expect(of({ background: "#1e293b" }, night).color).toBe("#e2e8f0");
  });

  it("gives headings the texts' font, unless they have their own", () => {
    expect(of({ font: "lora" })["--font-heading"]).toContain("Lora");
    expect(of({ font: "lora" }, { headingFont: "outfit" })).not.toHaveProperty("--font-heading");
    expect(of({ font: "lora", headingFont: "outfit" })["--font-heading"]).toContain("Outfit");
    expect(of({ font: "constructor" })).toEqual({});
  });
});
