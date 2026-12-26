/**
 * A map's own CSS (D-204, D-223). The browser reads it, and what it understood is written
 * anew inside a rule that reaches the map's page alone: a brace too many can't end that
 * rule, as text put between two braces could. Three things are left out: what would reach
 * further, what would load something from elsewhere, and what can't be read. The result
 * is read once more before it is used.
 */
import { declarations, readable, type Token, tokens } from "./cssTokens.ts";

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
/** Before the names of its keyframes, which count in the whole document. */
const OURS = "karta-own-";

/** Where a picture of the page is, by its name; null while that isn't known. */
type Address = (name: string) => string | null;

export interface OwnCss {
  text: string;
  /** How many rules the browser read. */
  rules: number;
  /** What was left out, in the author's words. */
  left: string[];
}

// ------------------------------------------------------------ what values load

/** Their strings are addresses, and what they hold may only be what is listed after them. */
const PICTURES = /^(?:-webkit-)?image(?:-set)?$/;
const IN_PICTURES =
  /^(?:url|src|type|calc|(?:-webkit-)?image-set|(?:repeating-)?(?:linear|radial|conic)-gradient|rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix)$/;
/** In these a string is a text. In one that Karta doesn't know, it may be an address. */
const TEXTS =
  /^(?:var|env|attr|if|style|type|counters?|symbols|format|string|leader|target-counters?|target-text)$/;

interface Loads {
  /** The addresses, with their place in the text. */
  found: { address: string; start: number; end: number }[];
  /** Whether all that may be an address is among them. */
  known: boolean;
}

/** What a value may load. `texts`: strings in functions that Karta doesn't know are texts. */
function loads(value: readonly Token[], texts = false): Loads {
  const found: Loads["found"] = [];
  let known = true;
  const open: string[] = [];
  const parts = value.filter((t) => t.type !== "space" && t.type !== "comment");
  parts.forEach((token, at) => {
    const { type, start, end } = token;
    const inPicture = open.some((name) => PICTURES.test(name));
    if (type === "bad") known = false;
    else if (type === "url") found.push({ address: token.value, start, end });
    else if (type === "function") {
      const name = token.value.toLowerCase();
      open.push(name);
      if (inPicture && !IN_PICTURES.test(name)) known = false;
      if (name === "url" || name === "src") {
        // Only a plain address: with var() in it, nobody knows it before it is used.
        const [address, close] = [parts[at + 1], parts[at + 2]];
        if (address?.type === "string" && close?.type === "sign" && close.value === ")") {
          found.push({ address: address.value, start, end: close.end });
        } else known = false;
      }
    } else if (type === "sign") {
      if (/^[([{]$/.test(token.value)) open.push(token.value);
      else if (/^[)\]}]$/.test(token.value)) open.pop();
    } else if (type === "string") {
      const inner = open.at(-1) ?? "";
      if (inner === "url" || inner === "src" || inner === "type") return;
      if (inPicture) found.push({ address: token.value, start, end });
      else if (!texts && /^[a-z-]/.test(inner) && !TEXTS.test(inner)) known = false;
    }
  });
  return { found, known };
}

const isData = (address: string) => /^data:/i.test(address.trim());

/** The page's own picture that an address means: its name, alone or at the end of a path. */
function pictureIn(address: string, pictures: ReadonlySet<string>): string | null {
  let url: URL;
  try {
    url = new URL(address, window.location.href);
  } catch {
    return null;
  }
  const name = url.pathname.split("/").at(-1) ?? "";
  return url.origin === window.location.origin && pictures.has(name) ? name : null;
}

// ------------------------------------------------------------------ keyframes

const ANIMATION = /^(?:-webkit-|-moz-)?animation(?:-name)?$/;
/** Words of the shorthand that come before a name. */
const NOT_NAMES =
  /^(?:none|normal|reverse|alternate|alternate-reverse|infinite|forwards|backwards|both|running|paused|auto|linear|ease|ease-in|ease-out|ease-in-out|step-start|step-end|initial|inherit|unset|revert|revert-layer)$/i;
const NAMED_WITHIN = /^(?:var|env|attr)$/i;

/** Every rule, with those inside it. */
function* everyRule(rules: Iterable<CSSRule>): Generator<CSSRule> {
  for (const rule of rules) {
    yield rule;
    yield* everyRule((rule as Partial<CSSGroupingRule>).cssRules ?? []);
  }
}

const styleOf = (rule: CSSRule) => (rule as Partial<CSSStyleRule>).style;

const inVar = (value: readonly Token[]) =>
  value.flatMap((token, at) => {
    const before = value.slice(0, at).findLast((t) => t.type !== "space" && t.type !== "comment");
    const isRef = before?.type === "function" && before.value.toLowerCase() === "var";
    return isRef && token.type === "ident" ? [token.value] : [];
  });

/** The names of its keyframes, and the custom properties that an animation is made of. */
function animations(rules: readonly CSSRule[]) {
  const names = new Set<string>();
  const uses = new Map<string, Set<string>>();
  const properties = new Set<string>();
  for (const rule of everyRule(rules)) {
    if (typeOf(rule) === "CSSKeyframesRule") names.add((rule as CSSKeyframesRule).name);
    for (const part of declarations(styleOf(rule)?.cssText ?? "")) {
      if (!part) continue;
      if (ANIMATION.test(part.name.toLowerCase())) {
        for (const name of inVar(part.value)) properties.add(name);
      } else if (part.name.startsWith("--")) {
        uses.set(part.name, new Set([...(uses.get(part.name) ?? []), ...inVar(part.value)]));
      }
    }
  }
  // Those that they are made of in turn; a set goes on to what is added meanwhile.
  for (const name of properties) for (const inner of uses.get(name) ?? []) properties.add(inner);
  return { names, properties };
}

// ---------------------------------------------------------------- the rules

const shorten = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
};

class Writer {
  readonly left = new Set<string>();
  readonly pictures: ReadonlySet<string>;
  readonly address: Address;
  readonly own: ReturnType<typeof animations>;

  constructor(rules: readonly CSSRule[], pictures: ReadonlySet<string>, address: Address) {
    this.pictures = pictures;
    this.address = address;
    this.own = animations(rules);
  }

  /** Declarations without those that load something from elsewhere. */
  style(css: string): string {
    const kept: string[] = [];
    let changed = false;
    for (const part of declarations(css)) {
      const written = part && this.value(part);
      if (written) {
        kept.push(written);
        changed ||= written !== part.text;
      } else changed = true;
    }
    // What needs no change stays as the browser wrote it.
    return changed ? kept.map((text) => `${text};`).join(" ") : css;
  }

  private value(part: NonNullable<ReturnType<typeof declarations>[number]>): string | null {
    const { name, value, text } = part;
    const { found, known } = loads(value);
    const changes: { start: number; end: number; to: string }[] = [];
    let waits = false;
    let foreign = !known;
    for (const { address, start, end } of found) {
      if (isData(address)) continue;
      const picture = pictureIn(address, this.pictures);
      const to = picture && this.address(picture);
      if (!picture) foreign = true;
      else if (to) changes.push({ start, end, to: `url(${JSON.stringify(to)})` });
      else waits = true;
    }
    if (foreign) {
      this.left.add(shorten(text));
      return null;
    }
    if (waits) return null;
    changes.push(...this.renamed(name, value));
    if (changes.length === 0) return text;
    const from = value[0]?.start ?? 0;
    let written = "";
    let at = from;
    const source = text.slice(text.length - ((value.at(-1)?.end ?? from) - from));
    for (const { start, end, to } of changes.sort((a, b) => a.start - b.start)) {
      written += source.slice(at - from, start - from) + to;
      at = end;
    }
    return `${name.startsWith("--") ? CSS.escape(name) : name}:${written}${source.slice(at - from)}`;
  }

  /** Its own keyframes in an animation, under their new names. */
  private renamed(name: string, value: readonly Token[]) {
    const { names, properties } = this.own;
    const direct = ANIMATION.test(name.toLowerCase());
    if (names.size === 0 || !(direct || properties.has(name))) return [];
    const single = /-name$/i.test(name);
    const parts = value.filter((t) => t.type !== "space" && t.type !== "comment");
    return parts.flatMap((token, at) => {
      const before = parts[at - 1];
      const other = before?.type === "function" && NAMED_WITHIN.test(before.value);
      if (other || !(token.type === "string" || token.type === "ident")) return [];
      if (!names.has(token.value) || (!single && NOT_NAMES.test(token.value))) return [];
      return [{ start: token.start, end: token.end, to: CSS.escape(OURS + token.value) }];
    });
  }

  /** What stands before the braces: a condition may name an address too, which nobody needs. */
  private plain(rule: CSSRule): boolean {
    const all = tokens(readable(rule.cssText));
    const brace = all.findIndex((t) => t.type === "sign" && t.value === "{");
    const { found, known } = loads(all.slice(0, Math.max(brace, 0)), true);
    return known && found.length === 0;
  }

  /** Takes out of a rule what doesn't belong; false for a rule that goes as a whole. */
  prune(rule: CSSRule): boolean {
    const type = typeOf(rule);
    if (!(isKept(type) || type === "CSSNestedDeclarations" || type === "CSSKeyframesRule")) {
      this.left.add(shorten(rule.cssText.split("{")[0] ?? ""));
      return false;
    }
    if (!this.plain(rule)) {
      this.left.add(shorten(rule.cssText.split("{")[0] ?? ""));
      return false;
    }
    if (type === "CSSKeyframesRule") {
      const frames = rule as CSSKeyframesRule;
      for (const frame of frames.cssRules ?? []) this.restyle(frame);
      frames.name = OURS + frames.name;
      return true;
    }
    const style = rule as Partial<CSSStyleRule>;
    if (style.selectorText?.includes(FROM)) {
      // From inside, its class doesn't reach the page's own element.
      style.selectorText = style.selectorText.replace(/\.karta-page(?![\w-])/g, ":scope");
    }
    this.restyle(rule);
    const holder = rule as Partial<CSSGroupingRule>;
    if (!holder.cssRules || !holder.deleteRule) return true;
    for (let at = holder.cssRules.length - 1; at >= 0; at -= 1) {
      const inner = holder.cssRules[at];
      if (inner && !this.prune(inner)) holder.deleteRule(at);
    }
    return true;
  }

  private restyle(rule: CSSRule): void {
    const style = styleOf(rule);
    if (!style) return;
    const before = readable(style.cssText);
    const after = this.style(before);
    if (after !== before) style.cssText = after;
  }
}

/** The rules inside one that reaches the page alone, and the keyframes beside it. */
export function scopeCss(
  rules: Iterable<CSSRule>,
  pictures: ReadonlySet<string> = new Set(),
  address: Address = () => null,
): { text: string; left: string[] } {
  const all = [...rules];
  const writer = new Writer(all, pictures, address);
  const inside: string[] = [];
  const outside: string[] = [];
  for (const rule of all) {
    if (!writer.prune(rule)) continue;
    (typeOf(rule) === "CSSKeyframesRule" ? outside : inside).push(rule.cssText);
  }
  if (inside.length > 0) {
    outside.push(`@scope (${FROM}) to (${NOT_IN}) {\n${inside.join("\n")}\n}`);
  }
  return { text: outside.join("\n"), left: [...writer.left] };
}

/** Whether the text is what `scopeCss` meant to write, whatever it was made of. */
function holds(text: string, given: ReadonlySet<string>): boolean {
  const { found, known } = loads(tokens(readable(text)), true);
  if (!known || !found.every(({ address }) => isData(address) || given.has(address))) return false;
  const read = new CSSStyleSheet();
  read.replaceSync(text);
  const top = [...read.cssRules];
  const frames = [...everyRule(top)].filter((rule) => typeOf(rule) === "CSSKeyframesRule");
  return (
    top.every((rule) => ["CSSScopeRule", "CSSKeyframesRule"].includes(typeOf(rule))) &&
    top.filter((rule) => typeOf(rule) === "CSSScopeRule").length <= 1 &&
    frames.every((rule) => (rule as CSSKeyframesRule).name.startsWith(OURS))
  );
}

/** Rules that a style sheet made by a script skips without a word. */
const SKIPPED = /^(?:import|charset|namespace)$/i;

/** What the browser left of it, and what Karta left of that. */
export function readCss(
  css: string,
  pictures: ReadonlySet<string> = new Set(),
  address: Address = (name) => name,
): OwnCss {
  const read = new CSSStyleSheet();
  read.replaceSync(css);
  const rules = [...read.cssRules];
  const skipped = tokens(readable(css)).flatMap(({ type, value }) =>
    type === "at" && SKIPPED.test(value) ? [`@${value.toLowerCase()}`] : [],
  );
  // Without @scope nothing keeps it inside the page, so the page goes without it.
  if (!("CSSScopeRule" in window)) {
    return { text: "", rules: rules.length, left: ["all of it: this browser is too old"] };
  }
  const given = new Set<string>();
  const { text, left } = scopeCss(rules, pictures, (name) => {
    const found = address(name);
    if (found) given.add(found);
    return found;
  });
  const fits = holds(text, given);
  return {
    text: fits ? text : "",
    rules: rules.length,
    left: [...new Set([...skipped, ...(fits ? left : ["all of it: it could not be read safely"])])],
  };
}

/** Puts it on this document; answers how to take it off. `picture` as in PageData. */
export function applyCss(
  css: string,
  pictures: ReadonlySet<string>,
  picture: (name: string) => string | Promise<string>,
): () => void {
  const sheet = new CSSStyleSheet();
  const known = new Map<string, string>();
  const coming = new Map<string, Promise<unknown>>();
  let gone = false;
  const draw = () => {
    const { text } = readCss(css, pictures, (name) => {
      const found = known.get(name) ?? (coming.has(name) ? null : picture(name));
      if (typeof found === "string" || found === null) return found;
      // Those of a private map are fetched first: the rest needn't wait for them.
      const arrival = found.then(
        (url) => {
          known.set(name, url);
          if (!gone) draw();
        },
        () => {},
      );
      coming.set(name, arrival);
      return null;
    });
    sheet.replaceSync(text);
  };
  draw();
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  return () => {
    gone = true;
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter((item) => item !== sheet);
  };
}
