import { describe, expect, it } from "vitest";
import { scopeCss } from "./ownCss.ts";

/** As a browser gives a rule: what counts is its class's name and its text. */
function rule(type: string, cssText: string, inner?: CSSRule[]): CSSRule {
  const made = Object.create({ constructor: { name: type } });
  if (!inner) return Object.assign(made, { cssText });
  const cssRules = [...inner];
  Object.defineProperty(made, "cssText", {
    get: () => `${cssText} { ${cssRules.map((r) => r.cssText).join(" ")} }`,
  });
  return Object.assign(made, { cssRules, deleteRule: (at: number) => cssRules.splice(at, 1) });
}

describe("a map's own CSS (D-204)", () => {
  it("keeps it inside the page", () => {
    const css = scopeCss([rule("CSSStyleRule", "body { color: red; }")], true);
    expect(css).toBe("@scope (.karta-page) to (.karta-editing) {\nbody { color: red; }\n}");
    expect(scopeCss([rule("CSSStyleRule", ".a { top: 0; }")], false)).toMatch(/^\.karta-page \{/);
  });

  it("lets the page's own element be named by its class", () => {
    const named = () =>
      Object.assign(rule("CSSStyleRule", ""), {
        selectorText: ".karta-page[data-embed] .karta-page-x",
      }) as CSSStyleRule;
    const [first, second] = [named(), named()];
    scopeCss([first], true);
    expect(first.selectorText).toBe(":scope[data-embed] .karta-page-x");
    scopeCss([second], false);
    expect(second.selectorText).toBe("&[data-embed] .karta-page-x");
  });

  it("leaves out what would reach further", () => {
    const far = ["CSSImportRule", "CSSFontFaceRule", "CSSPropertyRule", "CSSPageRule", "Other"];
    expect(
      scopeCss(
        far.map((type) => rule(type, "far")),
        true,
      ),
    ).toBe("");
    const media = rule("CSSMediaRule", "@media print", [
      rule("CSSFontFaceRule", "far"),
      rule("CSSStyleRule", ".a { top: 0; }"),
      rule("CSSSupportsRule", "@supports (top: 0)", [rule("CSSPropertyRule", "far")]),
    ]);
    const css = scopeCss([media], true);
    expect(css).toContain(".a { top: 0; }");
    expect(css).not.toContain("far");
  });

  it("puts keyframes beside the scope, where they belong", () => {
    const frames = rule("CSSKeyframesRule", "@keyframes x { }");
    expect(scopeCss([frames], true)).toBe("@keyframes x { }");
  });
});
