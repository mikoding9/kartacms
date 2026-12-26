import { checkDesign } from "@karta/job-types/map-design";
import { describe, expect, it } from "vitest";
import { declarations, tokens } from "./cssTokens.ts";
import { scopeCss } from "./ownCss.ts";

/*
 * jsdom has no style sheets made by scripts, so these rules are made up. What the three
 * browsers make of real CSS is in browser-tests/tests/others-content.test.ts.
 */

/** As a browser gives a rule: what counts is its class's name, its text and its parts. */
function rule(type: string, head: string, inner?: CSSRule[]): CSSRule {
  const made = Object.create({ constructor: { name: type } });
  if (!inner) return Object.assign(made, { cssText: head });
  const cssRules = [...inner];
  Object.defineProperty(made, "cssText", {
    get: () => `${head} { ${cssRules.map((r) => r.cssText).join(" ")} }`,
  });
  return Object.assign(made, { cssRules, deleteRule: (at: number) => cssRules.splice(at, 1) });
}

/** One with declarations. */
function styled(css: string, selectorText = ".a", type = "CSSStyleRule") {
  const made = Object.create({ constructor: { name: type } });
  Object.assign(made, { selectorText, style: { cssText: css } });
  Object.defineProperty(made, "cssText", {
    get: () => `${made.selectorText} { ${made.style.cssText} }`,
  });
  return made as CSSStyleRule;
}

function keyframes(name: string, css = "top: 0px;") {
  const made = Object.create({ constructor: { name: "CSSKeyframesRule" } });
  Object.assign(made, { name, cssRules: [styled(css, "to", "CSSKeyframeRule")] });
  Object.defineProperty(made, "cssText", {
    get: () => `@keyframes ${made.name} { ${made.cssRules[0].cssText} }`,
  });
  return made as CSSKeyframesRule;
}

const PICTURE = "00000000-0000-4000-8000-000000000001.png";
const pictures = new Set([PICTURE]);
/** What is left of some declarations. */
function left(css: string): string {
  const one = styled(css);
  scopeCss([one], pictures, (name) => `/pub/maps/m/images/${name}`);
  return one.style.cssText;
}

describe("a map's own CSS (D-204)", () => {
  it("keeps it inside the page", () => {
    const { text } = scopeCss([rule("CSSStyleRule", "body { color: red; }")]);
    expect(text).toBe("@scope (.karta-page) to (.karta-editing) {\nbody { color: red; }\n}");
  });

  it("lets the page's own element be named by its class", () => {
    const named = styled("", ".karta-page[data-embed] .karta-page-x");
    scopeCss([named]);
    expect(named.selectorText).toBe(":scope[data-embed] .karta-page-x");
  });

  it("leaves out what would reach further, and says so", () => {
    const far = ["CSSImportRule", "CSSFontFaceRule", "CSSPropertyRule", "CSSPageRule", "Other"];
    expect(scopeCss(far.map((type) => rule(type, "@far { x }")))).toEqual({
      text: "",
      left: ["@far"],
    });
    const media = rule("CSSMediaRule", "@media print", [
      rule("CSSFontFaceRule", "@font-face { far }"),
      rule("CSSStyleRule", ".a { top: 0; }"),
      rule("CSSSupportsRule", "@supports (top: 0)", [rule("CSSPropertyRule", "@property far {}")]),
    ]);
    const css = scopeCss([media]);
    expect(css.text).toContain(".a { top: 0; }");
    expect(css.text).not.toContain("far");
    expect(css.left).toEqual(["@property far", "@font-face"]);
  });
});

describe("what own CSS may load (D-223)", () => {
  it.each([
    "background: url(https://x.example/a);",
    'background: red url("https://x.example/a") no-repeat;',
    "background: URL( //x.example/a );",
    "background: u\\72l(https://x.example/a);",
    "background: \\000075 rl('https://x.example/a');",
    "--a: url(https://x.example/a);",
    "--a: /* ' */ uRl(https://x.example/a) /* ' */;",
    "--a: { b: url(https://x.example/a) };",
    "--a: url(a'b);",
    "background: var(--b, url(https://x.example/a));",
    "background: image-set('https://x.example/a' 1x);",
    "background: -webkit-image-set(url(https://x.example/a) 1x);",
    "background: image-set(var(--a) 1x);",
    "background: image-set(linear-gradient(red, red) 1x, attr(title) 2x);",
    "background: src('https://x.example/a');",
    "background: src(var(--a));",
    "background: image('https://x.example/a');",
    "background: some-day('https://x.example/a');",
    "background: url(/api/me);",
    "background: url(00000000-0000-4000-8000-000000000002.png);",
    `background: url(https://x.example/${PICTURE});`,
    "filter: url(#a);",
    "--a: 'never closed",
    "--a: (never closed;",
  ])("not %s", (css) => {
    expect(left(css)).toBe("");
    // What stands beside it stays.
    expect(left(`color: red; ${css}`)).toBe("color: red;");
  });

  it.each([
    "background: url(data:image/png;base64,AAAA);",
    "background: image-set('data:image/png;base64,AAAA' type('image/png') 1x);",
    "--a: Data:image; content: 'see https://x.example/a';",
    "content: counters(a, '.') attr(title, 'url(x)') var(--b, 'https://x.example');",
    "color: rgb(from var(--a) r g b / 50%); transform: rotate(1turn);",
    "quotes: '«' '»'; font-family: 'Some Font', serif;",
  ])("%s stays as it is", (css) => {
    expect(left(css)).toBe(css);
  });

  it("a picture of the page, wherever that is now", () => {
    const now = `url("/pub/maps/m/images/${PICTURE}")`;
    expect(left(`background: url(${PICTURE}) red;`)).toBe(`background: ${now} red;`);
    expect(left(`--a: url("/api/maps/1/images/${PICTURE}");`)).toBe(`--a: ${now};`);
    expect(left(`--a: image-set("${PICTURE}" 1x);`)).toBe(`--a: image-set(${now} 1x);`);
  });

  it("one that isn't there yet is left out without a word", () => {
    const one = styled(`background: url(${PICTURE}); top: 0;`);
    expect(scopeCss([one], pictures, () => null).left).toEqual([]);
    expect(one.style.cssText).toBe("top: 0;");
  });

  it("nothing in keyframes, nested rules and conditions either", () => {
    const load = "background: url(https://x.example/a);";
    const { text, left } = scopeCss([
      keyframes("a", load),
      rule("CSSMediaRule", "@media print", [styled(load)]),
      styled(load, "", "CSSNestedDeclarations"),
      rule("CSSContainerRule", "@container style(--a: url(https://x.example/b))", []),
    ]);
    expect(text).not.toContain("x.example");
    expect(left).toHaveLength(2);
  });

  it("no other field of a design takes an address", () => {
    const address = "url(https://x.example/a)";
    const fields = {
      ...Object.fromEntries(
        ["background", "text", "accent", "border"].map((name) => [name, `#ffffff;${address}`]),
      ),
      ...Object.fromEntries(
        ["font", "headingFont", "shadow", "radius", "padding", "fontSize"].map((n) => [n, address]),
      ),
    };
    for (const [name, value] of Object.entries(fields)) {
      expect(checkDesign({ version: 1, look: { [name]: value } }).ok).toBe(false);
      expect(checkDesign({ version: 1, look: { [name]: `lora\n${value}` } }).ok).toBe(false);
    }
  });
});

describe("the keyframes of own CSS (D-223)", () => {
  it("get names of their own, wherever an animation names them", () => {
    const [direct, through, other] = [
      styled("animation: 2s linear infinite spin; top: 0;"),
      styled("--spin: 1s spin; --more: var(--spin), spin 2s; animation: var(--more);"),
      styled('--word: spin; animation: 1s pulse; animation-name: "spin", none;'),
    ];
    const { text } = scopeCss([keyframes("spin"), direct, through, other]);
    expect(text).toMatch(/^@keyframes karta-own-spin \{/);
    expect(direct.style.cssText).toBe("animation: 2s linear infinite karta-own-spin; top: 0;");
    expect(through.style.cssText).toBe(
      "--spin: 1s karta-own-spin; --more: var(--spin), karta-own-spin 2s; animation: var(--more);",
    );
    expect(other.style.cssText).toBe(
      "--word: spin; animation: 1s pulse; animation-name: karta-own-spin, none;",
    );
  });
});

describe("CSS as tokens", () => {
  const read = (css: string) => tokens(css).map(({ type, value }) => `${type} ${value}`);
  it("reads numbers, marks and names as browsers do", () => {
    expect(read("1url(a")).toEqual(["number 1url", "sign (", "ident a"]);
    expect(read("<!--url(a)")).toEqual(["sign <!--", "url a"]);
    expect(read("-->url(a)")).toEqual(["sign -->", "url a"]);
    expect(read("#url(a")).toEqual(["hash url", "sign (", "ident a"]);
    expect(read("--url(a")).toEqual(["function --url", "ident a"]);
    expect(read("1e3url(a")).toEqual(["number 1e3url", "sign (", "ident a"]);
    expect(read("url( a\\)b )x")).toEqual(["url a)b", "ident x"]);
    expect(read("url(a b\\)c)x")).toEqual(["bad a", "ident x"]);
    expect(read("'a\\\nb\\'c'")).toEqual(["string ab'c"]);
  });
  it("splits declarations outside of brackets only", () => {
    const parts = declarations("a: 1; --b: { c: 1; d: (;) }; ; e/**/: ';'; f");
    expect(parts.map((part) => part?.text ?? null)).toEqual([
      "a: 1",
      "--b: { c: 1; d: (;) }",
      "e/**/: ';'",
      null,
    ]);
  });
});
