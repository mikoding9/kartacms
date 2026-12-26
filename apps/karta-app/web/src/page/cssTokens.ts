/**
 * CSS as tokens, as "CSS Syntax" describes it. The browser's own objects give the rules
 * and declarations of a style sheet, but a value only as text, and that of a custom
 * property as it was typed: with its comments, its escapes and any capitals.
 */

export interface Token {
  type:
    | "ident"
    | "function"
    | "at"
    | "hash"
    | "string"
    | "url"
    /** A string or an address that doesn't end as it should. */
    | "bad"
    | "number"
    | "space"
    | "comment"
    /** One character, such as a bracket. */
    | "sign";
  /** Without quotes, escapes and the bracket of a function. */
  value: string;
  start: number;
  end: number;
}

/** As every browser reads a style sheet before anything else. */
export const readable = (css: string) => css.replace(/\r\n?|\f/g, "\n").replaceAll("\0", "\uFFFD");

const isSpace = (c: string) => c === " " || c === "\n" || c === "\t";
const isDigit = (c: string) => c >= "0" && c <= "9";
const isHex = (c: string) => /^[0-9a-f]$/i.test(c);
const isNameStart = (c: string) => /^[a-z_]$/i.test(c) || c > "\x7f";
const isName = (c: string) => isNameStart(c) || isDigit(c) || c === "-";

/** `css` must be `readable`. */
export function tokens(css: string): Token[] {
  const found: Token[] = [];
  let at = 0;
  const next = (by = 0) => css.charAt(at + by);

  const escapes = (by = 0) => next(by) === "\\" && next(by + 1) !== "\n";
  const startsName = () => {
    if (next() !== "-") return isNameStart(next()) || escapes();
    return isNameStart(next(1)) || next(1) === "-" || escapes(1);
  };
  const startsNumber = () => {
    const sign = next() === "+" || next() === "-" ? 1 : 0;
    return isDigit(next(sign)) || (next(sign) === "." && isDigit(next(sign + 1)));
  };

  /** After the backslash. */
  function escaped(): string {
    if (!isHex(next())) {
      const code = css.codePointAt(at);
      if (code === undefined) return "\uFFFD";
      const char = String.fromCodePoint(code);
      at += char.length;
      return char;
    }
    let hex = "";
    while (hex.length < 6 && isHex(next())) hex += css[at++];
    if (isSpace(next())) at++;
    const code = Number.parseInt(hex, 16);
    const none = code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff);
    return none ? "\uFFFD" : String.fromCodePoint(code);
  }
  function name(): string {
    let read = "";
    for (;;) {
      if (isName(next())) read += css[at++];
      else if (at < css.length && escapes()) {
        at++;
        read += escaped();
      } else return read;
    }
  }
  function string(): [Token["type"], string] {
    const quote = css[at++];
    let read = "";
    while (at < css.length) {
      if (next() === quote) {
        at++;
        return ["string", read];
      }
      if (next() === "\n") return ["bad", read];
      if (next() !== "\\") read += css[at++];
      else {
        at++;
        // At a line's end the string goes on in the next one.
        if (next() === "\n") at++;
        else if (at < css.length) read += escaped();
      }
    }
    return ["bad", read];
  }
  /** An address without quotes, after `url(`. */
  function address(): [Token["type"], string] {
    let read = "";
    while (isSpace(next())) at++;
    while (at < css.length) {
      if (next() === ")") {
        at++;
        return ["url", read];
      }
      if (isSpace(next())) {
        while (isSpace(next())) at++;
        if (next() === ")") continue;
        break;
      }
      // biome-ignore lint/suspicious/noControlCharactersInRegex: they may not stand in an address
      if (/^["'(\x01-\x08\x0b\x0e-\x1f\x7f]$/.test(next())) break;
      if (next() !== "\\") read += css[at++];
      else if (escapes()) {
        at++;
        read += escaped();
      } else break;
    }
    // What is left of a bad one goes on to its bracket.
    while (at < css.length && next() !== ")") {
      if (escapes()) {
        at++;
        escaped();
      } else at++;
    }
    at++;
    return ["bad", read];
  }
  function one(): [Token["type"], string] {
    const c = next();
    if (css.startsWith("/*", at)) {
      const end = css.indexOf("*/", at + 2);
      at = end < 0 ? css.length : end + 2;
      return [end < 0 ? "bad" : "comment", ""];
    }
    if (isSpace(c)) {
      while (isSpace(next())) at++;
      return ["space", " "];
    }
    if (c === '"' || c === "'") return string();
    for (const sign of ["<!--", "-->"]) {
      if (css.startsWith(sign, at)) {
        at += sign.length;
        return ["sign", sign];
      }
    }
    if (startsNumber()) {
      const from = at;
      at++;
      while (isDigit(next())) at++;
      if (next() === "." && isDigit(next(1))) at++;
      while (isDigit(next())) at++;
      const exponent = /^e[+-]?\d+/i.exec(css.slice(at, at + 20));
      if (exponent) at += exponent[0].length;
      if (startsName()) name();
      else if (next() === "%") at++;
      return ["number", css.slice(from, at)];
    }
    if (startsName()) {
      const read = name();
      if (next() !== "(") return ["ident", read];
      at++;
      if (read.toLowerCase() !== "url") return ["function", read];
      let ahead = 0;
      while (isSpace(next(ahead))) ahead++;
      return next(ahead) === '"' || next(ahead) === "'" ? ["function", read] : address();
    }
    at++;
    if (c === "#" && (isName(next()) || escapes())) return ["hash", name()];
    if (c === "@" && startsName()) return ["at", name()];
    return ["sign", c];
  }

  while (at < css.length) {
    const start = at;
    const [type, value] = one();
    found.push({ type, value, start, end: Math.min(at, css.length) });
  }
  return found;
}

const CLOSES: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

/** The parts between `;`, outside of brackets. A part whose brackets stay open is null. */
export function declarations(
  css: string,
): ({ name: string; value: Token[]; text: string } | null)[] {
  const found: ReturnType<typeof declarations> = [];
  let part: Token[] = [];
  const open: string[] = [];
  let broken = false;
  const end = () => {
    const [first] = part;
    if (first) {
      const colon = part.findIndex((t) => t.type === "sign" && t.value === ":");
      const name = part.slice(0, Math.max(colon, 0)).filter((t) => t.type === "ident");
      const text = css.slice(first.start, part.at(-1)?.end);
      if (broken || open.length > 0 || name.length !== 1) found.push(null);
      else found.push({ name: name[0]?.value ?? "", value: part.slice(colon + 1), text });
    }
    part = [];
    broken = false;
  };
  for (const token of tokens(css)) {
    if (token.type === "bad") broken = true;
    if (token.type === "function") open.push(")");
    else if (token.type === "sign") {
      const closes = CLOSES[token.value];
      if (closes) open.push(closes);
      else if (/^[)\]}]$/.test(token.value) && open.pop() !== token.value) broken = true;
      else if (token.value === ";" && open.length === 0) {
        end();
        continue;
      }
    }
    if (part.length > 0 || (token.type !== "space" && token.type !== "comment")) part.push(token);
  }
  end();
  return found;
}
