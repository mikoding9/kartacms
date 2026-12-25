/**
 * A map's own CSS (D-204). The browser reads it, and what it understood is written anew
 * inside a rule that reaches the map's page alone: a brace too many can't end that rule,
 * as text put between two braces could. What would reach further is left out.
 */

/** Rules that hold other rules, or style parts of the page. */
const KEPT = [
  "CSSStyleRule",
  "CSSMediaRule",
  "CSSSupportsRule",
  "CSSContainerRule",
  "CSSLayerBlockRule",
  "CSSStartingStyleRule",
  "CSSScopeRule",
] as const;

/** The type by the class's name: the classes are missing where a browser doesn't know the rule. */
const typeOf = (rule: CSSRule) => Object.getPrototypeOf(rule)?.constructor?.name as string;

const isKept = (type: string) => (KEPT as readonly string[]).includes(type);

const FROM = ".karta-page";
/** The editor's own marks over the page are not part of it. */
const NOT_IN = ".karta-editing";

/**
 * Takes out what other rules may hold but shouldn't here, such as @font-face in @media,
 * and names the page's own element `page`, as its class doesn't reach it from inside.
 */
function prune(rule: CSSRule, page: string): void {
  const style = rule as Partial<CSSStyleRule>;
  if (style.selectorText?.includes(FROM)) {
    style.selectorText = style.selectorText.replace(/\.karta-page(?![\w-])/g, page);
  }
  const holder = rule as Partial<CSSGroupingRule>;
  if (!holder.cssRules || !holder.deleteRule) return;
  for (let at = holder.cssRules.length - 1; at >= 0; at -= 1) {
    const inner = holder.cssRules[at];
    if (!inner) continue;
    const type = typeOf(inner);
    if (isKept(type) || type === "CSSNestedDeclarations") prune(inner, page);
    else if (type !== "CSSKeyframesRule") holder.deleteRule(at);
  }
}

export function scopeCss(rules: Iterable<CSSRule>, scopes: boolean): string {
  const inside: string[] = [];
  const outside: string[] = [];
  for (const rule of rules) {
    const type = typeOf(rule);
    if (isKept(type)) {
      prune(rule, scopes ? ":scope" : "&");
      inside.push(rule.cssText);
    } else if (type === "CSSKeyframesRule") outside.push(rule.cssText);
  }
  if (inside.length > 0) {
    // A browser without @scope: nested in a rule for the page, which reaches as far.
    const head = scopes ? `@scope (${FROM}) to (${NOT_IN})` : FROM;
    outside.push(`${head} {\n${inside.join("\n")}\n}`);
  }
  return outside.join("\n");
}

/** What the browser left of it: how many rules it read, for the author. */
export function readCss(css: string): { text: string; rules: number } {
  const read = new CSSStyleSheet();
  // Skips what it doesn't understand, and every @import.
  read.replaceSync(css);
  const rules = [...read.cssRules];
  return { text: scopeCss(rules, "CSSScopeRule" in window), rules: rules.length };
}

/** Puts it on this document; answers how to take it off. */
export function applyCss(css: string): () => void {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(readCss(css).text);
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  return () => {
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter((item) => item !== sheet);
  };
}
