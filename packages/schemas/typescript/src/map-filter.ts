/**
 * A map layer's display filter (D-175) as a MapLibre expression, shared by
 * karta-app's server (the assembled style, the check at the save) and admin SPA
 * (the editor's canvas, for a filter not saved yet). The only translation of a
 * row rule for the client.
 *
 * The expression answers as the row rule's SQL does (`compileRowRule` in the
 * server), on attributes as Karta's tiles hold them (tiles/live.ts, and the
 * worker's builds):
 *
 * - integers, floats and booleans are values; everything else is PostgreSQL's
 *   text: numeric `12.50`, dates in ISO form, timestamps in UTC;
 * - a null is absent, and an integer primary key is the feature id, not a
 *   property. A tile's id can't be negative: such a feature has none.
 *
 * A null makes a comparison unknown, not false, so each condition is built in
 * two forms, "is true" and "is false"; `not` swaps them. No part of the
 * expression may fail at runtime: MapLibre then answers false for the whole
 * filter, also inside a `not` or an `any`. Hence the `typeof` guards.
 *
 * Licensed MIT, like the rest of this package.
 */
import { attributeKind, type RowRule, type RuleAttribute, validateRowRule } from "./row-rule.ts";

/** What the translation needs to know of a layer; an API layer or a cached one will do. */
export interface MapFilterLayer {
  kind: string;
  sourceType: string;
  attributes: readonly RuleAttribute[];
  /** Its tiles' feature id, when it is an integer. */
  primaryKey: string | null;
}

/** A MapLibre expression that gives a boolean. */
export type MapFilterExpression = unknown[];

export type MapFilterResult =
  | { ok: true; expression: MapFilterExpression }
  | {
      ok: false;
      /** Not a rule for this layer, or a rule its tiles can't answer as SQL does. */
      error: "invalid_filter" | "filter_not_supported";
      /** Where in the rule, e.g. `all[1].value`; empty for the whole of it. */
      path: string;
      /** For people. */
      reason: string;
    };

/**
 * The longest expression, as JSON. It is repeated in each style layer of the
 * assembled style, and a list on a numeric column takes far more room here than
 * in the rule. A list of 200 numbers, the most a rule may have, fits; one of 200
 * long texts may not.
 */
const MAX_EXPRESSION_LENGTH = 64_000;

/** Shows no feature: for a stored filter that no longer translates (D-175). */
export const HIDE_ALL: MapFilterExpression = ["literal", false];

type Expr = unknown;
/** A condition as "is true" and "is false"; neither holds when it is unknown. */
interface Condition {
  yes: Expr;
  no: Expr;
}

class Unsupported extends Error {
  readonly path: string;
  readonly reason: string;
  constructor(path: string, reason: string) {
    super(reason);
    this.path = path;
    this.reason = reason;
  }
}

/** Translates a filter for a layer, or says why it can't be used there. */
export function mapFilterExpression(rule: unknown, layer: MapFilterLayer): MapFilterResult {
  const unsupported = (path: string, reason: string): MapFilterResult => ({
    ok: false,
    error: "filter_not_supported",
    path,
    reason,
  });
  if (layer.kind !== "vector") return unsupported("", "A raster layer has no rows to filter.");
  if (layer.sourceType === "remote") {
    return unsupported(
      "",
      "The attributes of a remote layer aren't known, so it can't be filtered.",
    );
  }
  const check = validateRowRule(rule, layer.attributes);
  if (!check.ok) {
    const { path = "", message = "is not valid" } = check.errors[0] ?? {};
    return {
      ok: false,
      error: "invalid_filter",
      path,
      reason: `${path || "The filter"} ${message}.`,
    };
  }
  try {
    const expression = translate(check.rule, layer).yes as MapFilterExpression;
    return JSON.stringify(expression).length > MAX_EXPRESSION_LENGTH
      ? unsupported("", "The filter is too long for a map. Use fewer conditions or values.")
      : { ok: true, expression };
  } catch (e) {
    if (e instanceof Unsupported) return unsupported(e.path, e.reason);
    throw e;
  }
}

const all = (parts: Expr[]): Expr => (parts.length === 1 ? parts[0] : ["all", ...parts]);
const any = (parts: Expr[]): Expr => (parts.length === 1 ? parts[0] : ["any", ...parts]);
const not = (e: Expr): Expr => ["!", e];

const INTEGER_TYPES = new Set(["smallint", "integer", "bigint"]);

function translate(rule: RowRule, layer: MapFilterLayer): Condition {
  const types = new Map(layer.attributes.map((a) => [a.name, a.type.trim().toLowerCase()]));

  const walk = (node: RowRule, path: string): Condition => {
    const at = (key: string) => (path ? `${path}.${key}` : key);
    if ("all" in node) {
      const parts = node.all.map((n, i) => walk(n, `${at("all")}[${i}]`));
      return { yes: all(parts.map((p) => p.yes)), no: any(parts.map((p) => p.no)) };
    }
    if ("any" in node) {
      const parts = node.any.map((n, i) => walk(n, `${at("any")}[${i}]`));
      return { yes: any(parts.map((p) => p.yes)), no: all(parts.map((p) => p.no)) };
    }
    if ("not" in node) {
      const { yes, no } = walk(node.not, at("not"));
      return { yes: no, no: yes };
    }
    if (node.op === "intersects") {
      throw new Unsupported(
        path,
        "A map can't filter by area: a tile holds only the part of a shape inside it.",
      );
    }
    const type = types.get(node.attr) ?? "";
    const isId = node.attr === layer.primaryKey && INTEGER_TYPES.has(type);
    const value: Expr = ["get", node.attr];
    if (!("value" in node || "values" in node)) {
      if (isId) {
        throw new Unsupported(path, `“${node.attr}” is the feature id, which can't be empty.`);
      }
      const empty = ["==", value, null];
      return node.op === "is_null"
        ? { yes: empty, no: not(empty) }
        : { yes: not(empty), no: empty };
    }
    const column = isId ? idColumn(node.attr) : columnOf(node.attr, type, value);
    const known = column.known;
    const when = (test: Expr): Condition =>
      known === undefined
        ? { yes: test, no: not(test) }
        : { yes: all([known, test]), no: all([known, not(test)]) };
    switch (node.op) {
      case "in":
      case "not_in": {
        const { yes, no } = when(column.oneOf(node.values, (i) => `${at("values")}[${i}]`));
        if (node.op === "in") return { yes, no };
        // `x is not null and not (x = any(…))`: false, not unknown, for a null.
        return { yes: no, no: known === undefined ? yes : any([not(known), yes]) };
      }
      case "contains":
        return when(contains(node.value, node.attr, type, value, at("value")));
      default:
        return when(column.compare(node.op, node.value, at("value")));
    }
  };
  return walk(rule, "");
}

type Op = "eq" | "ne" | "lt" | "le" | "gt" | "ge";
type Constant = string | number | boolean;

interface Column {
  /** Whether the feature has a value of the column's type; undefined: always. */
  known: Expr | undefined;
  compare(op: Op, constant: Constant, path: string): Expr;
  oneOf(constants: readonly Constant[], path: (i: number) => string): Expr;
}

const isType = (value: Expr, type: "number" | "string" | "boolean"): Expr => [
  "==",
  ["typeof", value],
  type,
];

function columnOf(attr: string, type: string, value: Expr): Column {
  switch (attributeKind(type)) {
    case "number":
      if (type === "real") return realColumn(value);
      if (type.startsWith("numeric")) return numericColumn(type, value);
      return numberColumn(value, isType(value, "number"), type === "bigint" ? attr : undefined);
    case "boolean":
      return column(isType(value, "boolean"), (c) => ({ eq: ["==", value, c], lt: HIDE_ALL }));
    case "uuid":
      return textColumn(value, (c) => [c.toLowerCase()]);
    case "text":
      return textColumn(value, paddedForms(type));
    case "date":
    case "timestamp":
    case "timestamptz":
      return timeColumn(value, type);
    default:
      throw new Error(`No comparison for the type ${type}.`); // The rule was validated.
  }
}

/** A column from its `=` and `<`; the other operators follow, as in a total order. */
function column(
  known: Expr | undefined,
  of: (constant: Constant, path: string) => { eq: Expr; lt: Expr },
): Column {
  return {
    known,
    compare(op, constant, path) {
      const { eq, lt } = of(constant, path);
      switch (op) {
        case "eq":
          return eq;
        case "ne":
          return not(eq);
        case "lt":
          return lt;
        case "ge":
          return not(lt);
        case "le":
          return any([lt, eq]);
        case "gt":
          return not(any([lt, eq]));
      }
    },
    oneOf: (constants, path) => any(constants.map((c, i) => of(c, path(i)).eq)),
  };
}

// --- Numbers -------------------------------------------------------------------------

/** -(2^52 + 1) and beyond are read without their sign, so never as this or less. */
const MAX_BIGINT = 2 ** 52 - 1;

/**
 * Integers and double precision. `>` is said as "not ≤": PostgreSQL puts NaN
 * above every number, and in MapLibre each comparison with NaN is false.
 * `bigint` names a column whose values a client may round, which changes no
 * answer for a constant within ±(2^52 - 1). One gap is left: a client reads a value
 * below -2^52 without its sign, so `<` and `>` misjudge it. Refusing them for
 * every bigint would cost far more than such values, mostly hashes, are worth.
 */
function numberColumn(value: Expr, known: Expr | undefined, bigint: string | undefined): Column {
  const checked = (c: Constant, path: string): number => {
    const n = Number(c);
    if (bigint !== undefined && Math.abs(n) > MAX_BIGINT) {
      throw new Unsupported(
        path,
        `“${bigint}” holds big integers, and a map can't compare them exactly beyond ±${MAX_BIGINT}.`,
      );
    }
    return n;
  };
  return {
    ...column(known, (c, path) => {
      const n = checked(c, path);
      return { eq: ["==", value, n], lt: ["<", value, n] };
    }),
    oneOf: (constants, path) => [
      "in",
      value,
      ["literal", constants.map((c, i) => checked(c, path(i)))],
    ],
  };
}

/** The feature id: where a tile has none, it is negative, as a key is never null. */
function idColumn(attr: string): Column {
  const id: Expr = ["case", isType(["id"], "number"), ["id"], -1];
  const inner = numberColumn(id, undefined, attr);
  const checked = (c: Constant, path: string) => {
    if (Number(c) < 0) {
      throw new Unsupported(
        path,
        `“${attr}” is the feature id, and tiles don't hold negative ones.`,
      );
    }
  };
  return {
    known: undefined,
    compare(op, c, path) {
      checked(c, path);
      return inner.compare(op, c, path);
    },
    oneOf(constants, path) {
      for (const [i, c] of constants.entries()) checked(c, path(i));
      return inner.oneOf(constants, path);
    },
  };
}

/**
 * real: SQL rounds the constant to a real too. A live tile holds the real
 * itself, a published one a short decimal of it (0.1), so a value counts as the
 * real it is nearest to.
 */
function realColumn(value: Expr): Column {
  return column(isType(value, "number"), (c) => {
    const n = Number(c);
    const real = Math.fround(n);
    // Out of a real's range: SQL compares as double precision.
    if (!Number.isFinite(real) || (real === 0 && n !== 0)) {
      return { eq: ["==", value, n], lt: ["<", value, n] };
    }
    const below = (nextReal(real, -1) + real) / 2;
    const above = (nextReal(real, 1) + real) / 2;
    return {
      eq: ["all", [">", value, below], ["<", value, above]],
      lt: ["<=", value, below],
    };
  });
}

/** The real next to this one, up or down. Past the largest, where the next would be. */
function nextReal(real: number, direction: 1 | -1): number {
  if (real === 0) return direction * 2 ** -149;
  const bits = new Int32Array(1);
  const view = new Float32Array(bits.buffer);
  view[0] = real;
  bits[0] = (bits[0] ?? 0) + (real > 0 === direction > 0 ? 1 : -1);
  const next = view[0] ?? 0;
  return Number.isFinite(next) ? next : direction * 2 ** 128;
}

/** A finite number without an exponent: 1e-7 is 0.0000001. */
function plainDecimal(n: number): string {
  const [, sign = "", whole = "", fraction = "", power = "0"] =
    /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(n)) ?? [];
  const digits = whole + fraction;
  const point = whole.length + Number(power);
  if (point <= 0) return `${sign}0.${"0".repeat(-point)}${digits}`;
  if (point >= digits.length) return `${sign}${digits.padEnd(point, "0")}`;
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

/** Decimals of at most this many digits each have a double of their own, in the same order. */
const DOUBLE_DIGITS = 15;

/**
 * numeric is text in a tile. Read as a double it keeps its order against the
 * constant, but a longer decimal can round to the constant itself. Only then are
 * the two compared as text, digit by digit: so near each other they have their
 * points at the same place, except just below a power of ten (999.99… and 1000).
 */
function numericColumn(type: string, value: Expr): Column {
  const known = isType(value, "string");
  // NaN is above every number, as infinity is.
  const n: Expr = ["to-number", value, ["/", 1, 0]];
  const digits = Number(/^numeric\((\d+)/.exec(type)?.[1] ?? Number.POSITIVE_INFINITY);
  if (digits <= DOUBLE_DIGITS) return numberColumn(n, known, undefined);
  return column(known, (c) => {
    const constant = Number(c);
    const near = ["==", n, constant];
    // Too small for a double, or zero: told apart by no one.
    if (constant === 0) return { eq: near, lt: ["<", n, 0] };
    const text = plainDecimal(constant);
    // What follows the constant's own digits is `.000`, `000` or nothing.
    const same: Expr = [
      "all",
      ["==", ["slice", value, 0, text.length], text],
      ["==", ["to-number", ["slice", value, text.length], 1], 0],
    ];
    const sign = constant < 0 ? 1 : 0;
    const shorter: Expr[] = /^-?10+$/.test(text)
      ? [["==", ["slice", value, sign, sign + 1], "9"]]
      : [];
    const lower: Expr =
      constant > 0
        ? any([...shorter, ["<", value, text]])
        : all([[">", value, text], not(any([...shorter, same]))]);
    return {
      eq: ["all", near, same],
      lt: ["any", ["<", n, constant], ["all", near, lower]],
    };
  });
}

// --- Text ----------------------------------------------------------------------------

/** Text by equality; `forms` are the ways a tile may hold a constant. */
function textColumn(value: Expr, forms: (constant: string) => string[]): Column {
  const oneOf = (constants: readonly Constant[]): Expr => [
    "in",
    value,
    ["literal", constants.flatMap((c) => forms(String(c)))],
  ];
  return {
    ...column(isType(value, "string"), (c) => ({ eq: oneOf([c]), lt: HIDE_ALL })),
    oneOf,
  };
}

/** The length of a character(n), which SQL compares without its padding; undefined for the rest. */
function paddedLength(type: string): number | undefined {
  if (type === "character") return 1;
  const length = /^character\((\d+)\)$/.exec(type)?.[1];
  return length === undefined ? undefined : Number(length);
}

/** A live tile holds a character(n) padded, a published one may not. */
function paddedForms(type: string): (constant: string) => string[] {
  const length = paddedLength(type);
  if (length === undefined) return (c) => [c];
  return (c) => {
    if (c.endsWith(" ")) return [];
    return [c, c + " ".repeat(Math.max(0, length - [...c].length))];
  };
}

/**
 * `strpos(lower(x), lower(y)) > 0`. JavaScript and PostgreSQL lower a letter
 * alike, but for the Greek sigma, which JavaScript lowers by its place in the
 * word, and the letters that become two. That is checked in the filter's text
 * only: data with “İ” is one gap left, which the database may lower to “i”.
 */
function contains(needle: string, attr: string, type: string, value: Expr, path: string): Expr {
  if (paddedLength(type) !== undefined && needle.endsWith(" ")) {
    throw new Unsupported(path, `“${attr}” is padded with spaces, so the text can't end with one.`);
  }
  const odd = [...needle].find((c) => /[Σσς]/.test(c) || [...c.toLowerCase()].length > 1);
  if (odd !== undefined) {
    throw new Unsupported(
      path,
      `A map can't ignore the case of “${odd}” as the database does. Leave it out, or use “is”.`,
    );
  }
  return ["in", needle.toLowerCase(), ["downcase", value]];
}

// --- Dates and times -----------------------------------------------------------------

/**
 * ISO text sorts as time does, within four-digit years AD and against `infinity`
 * and `-infinity`. Later years have their first dash further on; years BC say so.
 */
function timeColumn(value: Expr, type: string): Column {
  return column(isType(value, "string"), (c, path) => {
    const text = timeText(String(c), type, path);
    return {
      eq: ["==", value, text],
      lt: [
        "case",
        ["in", "BC", value],
        true,
        [">", ["index-of", "-", value], 4],
        false,
        ["<", value, text],
      ],
    };
  });
}

const TIME =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?(?:Z|([+-])(\d{2}):?(\d{2})?)?$/;

/** A constant as PostgreSQL writes it, in UTC. */
function timeText(constant: string, type: string, path: string): string {
  if (type === "date") return constant;
  const [, y, mo, d, h, mi, s, fraction = "", sign, oh, om] = TIME.exec(constant) ?? [];
  const zoned = attributeKind(type) === "timestamptz";
  // Without a time zone the type ignores an offset.
  const offset = zoned && sign ? (sign === "-" ? -1 : 1) * (Number(oh) * 60 + Number(om ?? 0)) : 0;
  const time = new Date(
    Date.UTC(
      Number(y),
      Number(mo) - 1,
      Number(d),
      Number(h ?? 0),
      Number(mi ?? 0) - offset,
      Number(s ?? 0),
    ),
  );
  const year = time.getUTCFullYear();
  if (!(year >= 1 && year <= 9999)) {
    throw new Unsupported(path, "A map can't compare times outside the years 1 to 9999.");
  }
  const [date, clock] = time.toISOString().slice(0, 19).split("T");
  const micros = fraction.replace(/0+$/, "");
  return `${date} ${clock}${micros ? `.${micros}` : ""}${zoned ? "+00" : ""}`;
}

// --- Joining to a style layer --------------------------------------------------------

/**
 * A style layer's filter with a map's filter joined to it. MapLibre reads a
 * filter in its deprecated syntax or as an expression, never as a mix, so a
 * deprecated one is turned into an expression first.
 */
export function joinFilters(own: unknown, filter: MapFilterExpression): MapFilterExpression {
  if (own === undefined || own === null || own === true) return filter;
  const expression = isDeprecatedFilter(own) ? fromDeprecated(own) : own;
  // Side by side, so MapLibre can still set a condition on the camera apart.
  return Array.isArray(expression) && expression[0] === "all"
    ? [...expression, filter]
    : ["all", expression, filter];
}

/** The style spec's own reading (`isExpressionFilter`): what both syntaxes read alike is not deprecated. */
function isDeprecatedFilter(filter: unknown): boolean {
  return syntaxOf(filter) === "deprecated";
}

function syntaxOf(filter: unknown): "expression" | "deprecated" | "either" {
  if (typeof filter === "boolean") return "either";
  if (!Array.isArray(filter) || filter.length === 0) return "deprecated";
  const [op, first, second] = filter;
  switch (op) {
    case "has":
      if (filter.length < 2 || first === "$id" || first === "$type") return "deprecated";
      return filter.length === 2 ? "either" : "expression";
    case "in":
      return filter.length >= 3 && (typeof first !== "string" || Array.isArray(second))
        ? "expression"
        : "deprecated";
    case "!in":
    case "!has":
    case "none":
      return "deprecated";
    case "==":
    case "!=":
    case ">":
    case ">=":
    case "<":
    case "<=":
      return filter.length !== 3 || Array.isArray(first) || Array.isArray(second)
        ? "expression"
        : "deprecated";
    case "any":
    case "all": {
      const parts = filter.slice(1).map(syntaxOf);
      if (parts.includes("expression")) return "expression";
      return parts.includes("deprecated") ? "deprecated" : "either";
    }
    default:
      return "expression";
  }
}

function fromDeprecated(filter: unknown): Expr {
  if (typeof filter === "boolean") return filter;
  if (!Array.isArray(filter)) return true;
  const [op, key, ...values] = filter;
  if (filter.length <= 1) return op !== "any";
  const value: Expr =
    key === "$type" ? ["geometry-type"] : key === "$id" ? ["id"] : ["get", String(key)];
  const parts = () => filter.slice(1).map(fromDeprecated);
  const equals = (v: unknown): Expr => ["==", value, v];
  switch (op) {
    case "all":
      return ["all", ...parts()];
    case "any":
      return ["any", ...parts()];
    case "none":
      return not(["any", ...parts()]);
    case "==":
      return equals(values[0]);
    case "!=":
      return not(equals(values[0]));
    case "<":
    case "<=":
    case ">":
    case ">=":
      // An expression can't order booleans; the deprecated syntax has false below true.
      if (typeof values[0] === "boolean") {
        return ["all", isType(value, "boolean"), [op, ["to-number", value], Number(values[0])]];
      }
      // Values of different types don't compare: false, not an error.
      return ["all", ["==", ["typeof", value], typeof values[0]], [op, value, values[0]]];
    case "in":
      return values.length === 0 ? false : ["any", ...values.map(equals)];
    case "!in":
      return values.length === 0 ? true : not(["any", ...values.map(equals)]);
    case "has":
      return present(key, value);
    case "!has":
      return not(present(key, value));
    default:
      return true;
  }
}

const present = (key: unknown, value: Expr): Expr =>
  key === "$type" ? true : key === "$id" ? ["!=", value, null] : ["has", key];
