/**
 * CQL2 Text (D-162): a tokeniser and a recursive-descent parser that turn it
 * into the CQL2 JSON form, which `cql2-json.ts` checks against the layer.
 *
 * - Follows the standard's BNF (cql2.bnf): `OR` binds loosest, then `AND`, then
 *   `NOT`; keywords and function names in any case.
 * - Escapes in a string (/req/cql2-text/escaping): `''` and `\'` are a quote,
 *   `\\` a backslash, and `\a \b \t \n \v \f \r` control characters; any
 *   other backslash is itself. In a LIKE pattern `\\` stays, for LIKE.
 * - Beyond the BNF: a quoted name may hold any character, with `""` for a
 *   quote, because column names do; `MULTIPOINT (1 2, 3 4)` and `POINTZ`, which
 *   clients write.
 * - Every pass is linear in the text, and nesting is counted before recursing.
 */
import { ParamError } from "../data/params.js";
import { NumberText } from "./json.js";
import { FILTER_MAX_DEPTH } from "./types.js";

type Token =
  | { kind: "word" | "quoted" | "number" | "symbol"; text: string; at: number }
  /** `pattern` is the text as a LIKE pattern. */
  | { kind: "string"; text: string; pattern: string; at: number }
  | { kind: "end"; text: ""; at: number };

const SPACE = /[\s\u0085]+/y;
/** `identifier` in the BNF: the letters of XML names, then digits, dots and marks too. */
const START =
  ":_A-Za-z\\u{C0}-\\u{D6}\\u{D8}-\\u{F6}\\u{F8}-\\u{2FF}\\u{370}-\\u{37D}\\u{37F}-\\u{1FFE}" +
  "\\u{200C}\\u{200D}\\u{2070}-\\u{218F}\\u{2C00}-\\u{2FEF}\\u{3001}-\\u{D7FF}" +
  "\\u{F900}-\\u{FDCF}\\u{FDF0}-\\u{FFFD}\\u{10000}-\\u{EFFFF}";
const WORD = new RegExp(`[${START}][${START}.0-9\\u{300}-\\u{36F}\\u{203F}\\u{2040}]*`, "uy");
const NUMBER = /[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y;
const SYMBOL = /<>|<=|>=|[=<>(),+\-*/%^]/y;

const ARITHMETIC = new Set(["+", "-", "*", "/", "%", "^"]);
/** Words that are never a bare attribute name; quoted, they are. */
const RESERVED = new Set([
  "AND",
  "OR",
  "NOT",
  "LIKE",
  "BETWEEN",
  "IN",
  "IS",
  "NULL",
  "TRUE",
  "FALSE",
  "DIV",
]);

const GEOMETRIES: Record<string, string> = {
  POINT: "Point",
  LINESTRING: "LineString",
  POLYGON: "Polygon",
  MULTIPOINT: "MultiPoint",
  MULTILINESTRING: "MultiLineString",
  MULTIPOLYGON: "MultiPolygon",
  GEOMETRYCOLLECTION: "GeometryCollection",
};

/** The GeoJSON type a WKT keyword names, `POINTZ` included. */
function geometryType(word: string): string | undefined {
  const name = word.toUpperCase().replace(/Z$/, "");
  return Object.hasOwn(GEOMETRIES, name) ? GEOMETRIES[name] : undefined;
}

function show(text: string): string {
  return `“${text.length > 40 ? `${text.slice(0, 40)}…` : text}”`;
}

const CONTROL: Record<string, string> = {
  a: "\x07",
  b: "\b",
  t: "\t",
  n: "\n",
  v: "\v",
  f: "\f",
  r: "\r",
};

function notClosed(at: number, quote: string): ParamError {
  return new ParamError(
    `The filter's text that starts at character ${at + 1} is not closed with ${quote}.`,
  );
}

/** The name between double quotes that starts at `at`; a doubled quote is one. */
function quotedName(source: string, at: number): { text: string; end: number } {
  const parts: string[] = [];
  for (let from = at + 1; ; ) {
    const close = source.indexOf('"', from);
    if (close < 0) throw notClosed(at, '"');
    parts.push(source.slice(from, close));
    if (source[close + 1] !== '"') return { text: parts.join(""), end: close + 1 };
    parts.push('"');
    from = close + 2;
  }
}

/** The string between single quotes that starts at `at`, its escapes decoded. */
function quotedString(source: string, at: number): { text: string; pattern: string; end: number } {
  const text: string[] = [];
  const pattern: string[] = [];
  const special = /['\\]/g;
  for (let from = at + 1; ; ) {
    special.lastIndex = from;
    const found = special.exec(source);
    if (!found) throw notClosed(at, "'");
    const plain = source.slice(from, found.index);
    const next = source[found.index + 1] ?? "";
    let [one, forLike] = ["\\", "\\"];
    let length = 1;
    if (next === "'") {
      [one, forLike] = ["'", "'"];
      length = 2;
    } else if (found[0] === "'") {
      text.push(plain);
      pattern.push(plain);
      return { text: text.join(""), pattern: pattern.join(""), end: found.index + 1 };
    } else if (next === "\\") {
      forLike = "\\\\";
      length = 2;
    } else if (Object.hasOwn(CONTROL, next)) {
      one = forLike = CONTROL[next] as string;
      length = 2;
    }
    text.push(plain, one);
    pattern.push(plain, forLike);
    from = found.index + length;
  }
}

function tokenise(source: string): Token[] {
  const tokens: Token[] = [];
  let at = 0;
  const take = (pattern: RegExp): string | undefined => {
    pattern.lastIndex = at;
    return pattern.exec(source)?.[0];
  };
  while (at < source.length) {
    const space = take(SPACE);
    if (space) {
      at += space.length;
      continue;
    }
    const char = source[at];
    if (char === "'") {
      const { text, pattern, end } = quotedString(source, at);
      tokens.push({ kind: "string", text, pattern, at });
      at = end;
      continue;
    }
    if (char === '"') {
      const { text, end } = quotedName(source, at);
      tokens.push({ kind: "quoted", text, at });
      at = end;
      continue;
    }
    const kinds = [
      ["number", NUMBER],
      ["word", WORD],
      ["symbol", SYMBOL],
    ] as const;
    let found = false;
    for (const [kind, pattern] of kinds) {
      const text = take(pattern);
      if (text) {
        tokens.push({ kind, text, at });
        at += text.length;
        found = true;
        break;
      }
    }
    if (!found) {
      throw new ParamError(
        `The filter has an unexpected ${show(String.fromCodePoint(source.codePointAt(at) ?? 0))} at character ${at + 1}.`,
      );
    }
  }
  tokens.push({ kind: "end", text: "", at });
  return tokens;
}

type Json = unknown;
const negate = (node: Json, not: boolean): Json => (not ? { op: "not", args: [node] } : node);

class Parser {
  private index = 0;
  private depth = 0;
  constructor(private readonly tokens: readonly Token[]) {}

  parse(): Json {
    const filter = this.or();
    if (this.peek().kind !== "end") throw this.unexpected("AND, OR or the end");
    return filter;
  }

  private peek(ahead = 0): Token {
    return (this.tokens[this.index + ahead] ?? this.tokens.at(-1)) as Token;
  }

  private next(): Token {
    const token = this.peek();
    this.index += 1;
    return token;
  }

  private isSymbol(text: string, ahead = 0): boolean {
    const token = this.peek(ahead);
    return token.kind === "symbol" && token.text === text;
  }

  private takeSymbol(text: string): boolean {
    if (!this.isSymbol(text)) return false;
    this.index += 1;
    return true;
  }

  private symbol(text: string): void {
    if (!this.takeSymbol(text)) throw this.unexpected(`“${text}”`);
  }

  private isWord(word: string, ahead = 0): boolean {
    const token = this.peek(ahead);
    return token.kind === "word" && token.text.toUpperCase() === word;
  }

  private takeWord(word: string): boolean {
    if (!this.isWord(word)) return false;
    this.index += 1;
    return true;
  }

  private unexpected(expected: string): ParamError {
    const token = this.peek();
    if (token.kind === "end") return new ParamError(`The filter ends where ${expected} should be.`);
    const previous = this.tokens[this.index - 1];
    if (
      (token.kind === "symbol" && ARITHMETIC.has(token.text)) ||
      this.isWord("DIV") ||
      // `a -1` is a name and a signed number to the tokeniser.
      (token.kind === "number" &&
        /^[+-]/.test(token.text) &&
        (previous?.kind === "word" || previous?.kind === "quoted" || previous?.kind === "number"))
    ) {
      return new ParamError(
        `Arithmetic is not supported in a filter (character ${token.at + 1}); compare the attribute with a constant.`,
      );
    }
    return new ParamError(
      `The filter has ${show(token.text)} at character ${token.at + 1}, where ${expected} should be.`,
    );
  }

  private or(): Json {
    const args = [this.and()];
    while (this.takeWord("OR")) args.push(this.and());
    return args.length === 1 ? args[0] : { op: "or", args };
  }

  private and(): Json {
    const args = [this.factor()];
    while (this.takeWord("AND")) args.push(this.factor());
    return args.length === 1 ? args[0] : { op: "and", args };
  }

  private factor(): Json {
    const not = this.takeWord("NOT");
    return negate(this.primary(), not);
  }

  private primary(): Json {
    const token = this.peek();
    if (token.kind === "symbol" && token.text === "(") {
      this.depth += 1;
      if (this.depth > FILTER_MAX_DEPTH) {
        throw new ParamError(`The filter nests deeper than ${FILTER_MAX_DEPTH} levels.`);
      }
      this.index += 1;
      const inner = this.or();
      this.symbol(")");
      this.depth -= 1;
      return inner;
    }
    if (token.kind === "string" || token.kind === "number") throw this.literalFirst(token);
    if (token.kind === "word") {
      const word = token.text.toUpperCase();
      if (word === "TRUE" || word === "FALSE") {
        if (this.comparison(1)) throw this.literalFirst(token);
        this.index += 1;
        return word === "TRUE";
      }
      if (this.isSymbol("(", 1) && !RESERVED.has(word)) return this.call(word, token);
    }
    return this.predicate();
  }

  private literalFirst(token: Token): ParamError {
    return new ParamError(
      `A comparison starts with the attribute: put it before the constant ${show(token.text)} at character ${token.at + 1}.`,
    );
  }

  /** The comparison operator at a token, if it is one. */
  private comparison(ahead = 0): string | undefined {
    const token = this.peek(ahead);
    return token.kind === "symbol" && /^[=<>]/.test(token.text) ? token.text : undefined;
  }

  private call(word: string, token: Token): Json {
    if (word === "S_INTERSECTS") {
      this.index += 2;
      const first = this.spatial();
      this.symbol(",");
      const second = this.spatial();
      this.symbol(")");
      return { op: "s_intersects", args: [first, second] };
    }
    if (word === "DATE" || word === "TIMESTAMP" || word === "BBOX" || geometryType(word)) {
      throw this.literalFirst(token);
    }
    throw this.unsupported(token);
  }

  private unsupported(token: Token): ParamError {
    return new ParamError(
      `${show(token.text)} at character ${token.at + 1} is not supported; the only function a filter can use is S_INTERSECTS.`,
    );
  }

  /** An attribute's name: a quoted one, or a word that is not a keyword. */
  private property(): Json | undefined {
    const token = this.peek();
    if (
      token.kind === "quoted" ||
      (token.kind === "word" && !RESERVED.has(token.text.toUpperCase()))
    ) {
      this.index += 1;
      return { property: token.text };
    }
    return undefined;
  }

  private predicate(): Json {
    const property = this.property();
    if (property === undefined) throw this.unexpected("an attribute");
    const operator = this.comparison();
    if (operator) {
      this.index += 1;
      return { op: operator, args: [property, this.scalar()] };
    }
    if (this.takeWord("IS")) {
      const not = this.takeWord("NOT");
      if (!this.takeWord("NULL")) throw this.unexpected("NULL");
      return negate({ op: "isNull", args: [property] }, not);
    }
    const not = this.takeWord("NOT");
    if (this.takeWord("LIKE")) {
      const token = this.peek();
      if (token.kind !== "string") {
        if (token.kind === "word" && this.isSymbol("(", 1)) throw this.unsupported(token);
        throw this.unexpected("a pattern in single quotes");
      }
      this.index += 1;
      return negate({ op: "like", args: [property, token.pattern] }, not);
    }
    if (this.takeWord("BETWEEN")) {
      const low = this.scalar();
      if (!this.takeWord("AND")) throw this.unexpected("AND");
      return negate({ op: "between", args: [property, low, this.scalar()] }, not);
    }
    if (this.takeWord("IN")) {
      this.symbol("(");
      const values = [this.scalar()];
      while (this.takeSymbol(",")) values.push(this.scalar());
      this.symbol(")");
      return negate({ op: "in", args: [property, values] }, not);
    }
    throw this.unexpected(
      not ? "LIKE, BETWEEN or IN" : "a comparison such as =, LIKE, BETWEEN, IN or IS NULL",
    );
  }

  /** A constant to compare an attribute with. */
  private scalar(): Json {
    const token = this.peek();
    if (token.kind === "string") {
      this.index += 1;
      return token.text;
    }
    if (token.kind === "number") {
      this.index += 1;
      return new NumberText(token.text);
    }
    if (token.kind === "word") {
      const word = token.text.toUpperCase();
      if (word === "TRUE" || word === "FALSE") {
        this.index += 1;
        return word === "TRUE";
      }
      if (this.isSymbol("(", 1) && !RESERVED.has(word)) {
        if (word !== "DATE" && word !== "TIMESTAMP") throw this.unsupported(token);
        this.index += 2;
        const text = this.next();
        if (text.kind !== "string") {
          this.index -= 1;
          throw this.unexpected("text in single quotes");
        }
        this.symbol(")");
        return word === "DATE" ? { date: text.text } : { timestamp: text.text };
      }
    }
    if (this.property()) {
      throw new ParamError(
        `Comparing two attributes is not supported (${show(token.text)} at character ${token.at + 1}); text goes in single quotes.`,
      );
    }
    throw this.unexpected("a constant");
  }

  private spatial(): Json {
    const token = this.peek();
    if (token.kind === "word") {
      const type = geometryType(token.text);
      const tagged = this.isSymbol("(", 1) || (this.isWord("Z", 1) && this.isSymbol("(", 2));
      if (type && tagged) return this.geometry();
      if (this.isSymbol("(", 1)) {
        if (token.text.toUpperCase() !== "BBOX") throw this.unsupported(token);
        this.index += 2;
        const bbox = [this.coordinate()];
        while (this.takeSymbol(",")) bbox.push(this.coordinate());
        this.symbol(")");
        return { bbox };
      }
    }
    const property = this.property();
    if (property === undefined) throw this.unexpected("the geometry attribute or a geometry");
    return property;
  }

  private geometry(nested = false): Json {
    const token = this.next();
    const type = geometryType(token.text);
    if (token.kind !== "word" || !type || (nested && type === "GeometryCollection")) {
      this.index -= 1;
      throw this.unexpected("a geometry such as POINT");
    }
    this.takeWord("Z");
    const position = () => this.position();
    const bracketed = () => this.brackets(position);
    switch (type) {
      case "Point": {
        this.symbol("(");
        const coordinates = this.position();
        this.symbol(")");
        return { type, coordinates };
      }
      case "MultiPoint":
        return {
          type,
          coordinates: this.brackets(() => {
            if (!this.takeSymbol("(")) return this.position();
            const point = this.position();
            this.symbol(")");
            return point;
          }),
        };
      case "LineString":
        return { type, coordinates: bracketed() };
      case "Polygon":
      case "MultiLineString":
        return { type, coordinates: this.brackets(bracketed) };
      case "MultiPolygon":
        return { type, coordinates: this.brackets(() => this.brackets(bracketed)) };
      default:
        return { type, geometries: this.brackets(() => this.geometry(true)) };
    }
  }

  /** `( item, item, … )` */
  private brackets<T>(item: () => T): T[] {
    this.symbol("(");
    const items = [item()];
    while (this.takeSymbol(",")) items.push(item());
    this.symbol(")");
    return items;
  }

  private position(): number[] {
    const position = [this.coordinate(), this.coordinate()];
    if (this.peek().kind === "number") position.push(this.coordinate());
    return position;
  }

  private coordinate(): number {
    const token = this.peek();
    if (token.kind !== "number") throw this.unexpected("a coordinate");
    this.index += 1;
    return Number(token.text);
  }
}

/** CQL2 Text as its JSON form, numbers compared with an attribute as `NumberText`. */
export function parseCql2Text(text: string): unknown {
  return new Parser(tokenise(text)).parse();
}
