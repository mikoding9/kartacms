/**
 * The row-rule language (D-084), shared by karta-app's server and admin SPA:
 * the validator both run (the server's answer is the one that counts) and the
 * plain-words rendering the panel shows. The shape is defined by
 * packages/schemas/rules/row_rule.schema.json; this module checks that shape
 * by hand, then what a schema cannot: that each attribute exists, that its type
 * suits the operator and value, and the size limits.
 *
 * Licensed MIT, like the rest of this package.
 */
import type {
  RowRule,
  RowRuleCompare,
  RowRuleIntersects,
  RowRuleMembership,
} from "./generated/row_rule.ts";

export type { RowRule } from "./generated/row_rule.ts";

/** Limits on one rule (D-084). */
export const ROW_RULE_LIMITS = {
  /** Leaf conditions (comparisons, membership, null checks, contains, intersects). */
  conditions: 50,
  /** Positions over all polygons of all intersects conditions. */
  vertices: 1000,
  /** Nesting of all, any and not. */
  depth: 8,
  /** Values of one in or not-in condition. */
  values: 200,
  /** Length of one string value. */
  stringLength: 1000,
  /** Length of a contains value. */
  containsLength: 200,
} as const;

/** A layer attribute as the registry stores it: the PostgreSQL type from format_type(). */
export interface RuleAttribute {
  name: string;
  type: string;
}

/**
 * The family of a PostgreSQL type, which decides the operators and values a
 * rule may use on it. `other` (json, arrays, geometry, bytea, time, …) allows
 * null checks only.
 */
export type AttributeKind =
  "number" | "text" | "boolean" | "date" | "timestamp" | "timestamptz" | "uuid" | "other";

export type RowRuleOp =
  RowRuleCompare["op"] | RowRuleMembership["op"] | "is_null" | "not_null" | "contains";

const NUMBER_TYPES = new Set(["smallint", "integer", "bigint", "real", "double precision"]);
const TEXT_TYPES = new Set(["text", "citext", "name"]);

export function attributeKind(pgType: string): AttributeKind {
  const t = pgType.trim().toLowerCase();
  if (t.endsWith("[]")) return "other";
  if (NUMBER_TYPES.has(t) || t === "numeric" || t.startsWith("numeric(")) return "number";
  if (TEXT_TYPES.has(t) || t.startsWith("character varying") || t.startsWith("character("))
    return "text";
  if (t === "character") return "text";
  if (t === "boolean") return "boolean";
  if (t === "date") return "date";
  if (t.startsWith("timestamp") && t.endsWith("with time zone") && !t.endsWith("without time zone"))
    return "timestamptz";
  if (t.startsWith("timestamp")) return "timestamp";
  if (t === "uuid") return "uuid";
  return "other";
}

const OPERATORS: Record<AttributeKind, readonly RowRuleOp[]> = {
  number: ["eq", "ne", "lt", "le", "gt", "ge", "in", "not_in", "is_null", "not_null"],
  text: ["eq", "ne", "in", "not_in", "contains", "is_null", "not_null"],
  boolean: ["eq", "ne", "is_null", "not_null"],
  date: ["eq", "ne", "lt", "le", "gt", "ge", "is_null", "not_null"],
  timestamp: ["eq", "ne", "lt", "le", "gt", "ge", "is_null", "not_null"],
  timestamptz: ["eq", "ne", "lt", "le", "gt", "ge", "is_null", "not_null"],
  uuid: ["eq", "ne", "in", "not_in", "is_null", "not_null"],
  other: ["is_null", "not_null"],
};

/** The operators a rule may use on an attribute of this kind, in the order the panel offers them. */
export function operatorsFor(kind: AttributeKind): readonly RowRuleOp[] {
  return OPERATORS[kind];
}

export interface RowRuleError {
  /** Where in the rule, e.g. `all[1].value`; empty for the rule itself. */
  path: string;
  message: string;
}

export type RowRuleCheck = { ok: true; rule: RowRule } | { ok: false; errors: RowRuleError[] };

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function join(path: string, key: string | number): string {
  if (typeof key === "number") return `${path}[${key}]`;
  return path ? `${path}.${key}` : key;
}

/** A valid calendar date, e.g. 2024-02-30 is not. */
function validDate(text: string): boolean {
  const [y, m, d] = text.slice(0, 10).split("-").map(Number);
  if (y === undefined || m === undefined || d === undefined) return false;
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

/** Why a constant does not suit an attribute of this kind; undefined when it does. */
function valueProblem(kind: AttributeKind, value: unknown): string | undefined {
  switch (kind) {
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? undefined : "must be a number";
    case "text":
      if (typeof value !== "string") return "must be text";
      return value.length > ROW_RULE_LIMITS.stringLength
        ? `must be at most ${ROW_RULE_LIMITS.stringLength} characters`
        : undefined;
    case "boolean":
      return typeof value === "boolean" ? undefined : "must be true or false";
    case "date":
      return typeof value === "string" && DATE.test(value) && validDate(value)
        ? undefined
        : "must be a date, as YYYY-MM-DD";
    case "timestamp":
    case "timestamptz":
      return typeof value === "string" &&
        TIMESTAMP.test(value) &&
        validDate(value) &&
        !Number.isNaN(Date.parse(value.replace(" ", "T")))
        ? undefined
        : "must be a date and time, as YYYY-MM-DDTHH:MM:SS";
    case "uuid":
      return typeof value === "string" && UUID.test(value) ? undefined : "must be a UUID";
    case "other":
      return "cannot be compared";
  }
}

const LEAF_KEYS: Record<string, readonly string[]> = {
  eq: ["attr", "op", "value"],
  ne: ["attr", "op", "value"],
  lt: ["attr", "op", "value"],
  le: ["attr", "op", "value"],
  gt: ["attr", "op", "value"],
  ge: ["attr", "op", "value"],
  in: ["attr", "op", "values"],
  not_in: ["attr", "op", "values"],
  is_null: ["attr", "op"],
  not_null: ["attr", "op"],
  contains: ["attr", "op", "value"],
  intersects: ["op", "geometry"],
};

/**
 * Checks a rule for one layer. Returns the rule typed when it is valid, or
 * every problem found, each with its path. Attribute names are matched exactly.
 */
export function validateRowRule(
  value: unknown,
  attributes: readonly RuleAttribute[],
): RowRuleCheck {
  const errors: RowRuleError[] = [];
  const byName = new Map(attributes.map((a) => [a.name, attributeKind(a.type)]));
  let conditions = 0;
  let vertices = 0;

  const fail = (path: string, message: string) => {
    if (errors.length < 50) errors.push({ path, message });
  };

  const extraKeys = (node: Record<string, unknown>, allowed: readonly string[], path: string) => {
    for (const key of Object.keys(node)) {
      if (!allowed.includes(key)) fail(join(path, key), "is not allowed here");
    }
  };

  const checkRing = (ring: unknown, path: string) => {
    if (!Array.isArray(ring) || ring.length < 4) {
      fail(path, "must be a closed ring of at least 4 positions");
      return;
    }
    ring.forEach((pos, i) => {
      if (
        !Array.isArray(pos) ||
        pos.length !== 2 ||
        !pos.every((n) => typeof n === "number" && Number.isFinite(n))
      ) {
        fail(join(path, i), "must be [longitude, latitude]");
        return;
      }
      const [lon = 0, lat = 0] = pos as number[];
      if (lon < -180 || lon > 180 || lat < -90 || lat > 90) {
        fail(join(path, i), "must be a WGS84 longitude and latitude");
      }
    });
    vertices += ring.length;
    const first = ring[0];
    const last = ring[ring.length - 1];
    if (
      Array.isArray(first) &&
      Array.isArray(last) &&
      (first[0] !== last[0] || first[1] !== last[1])
    ) {
      fail(path, "must end where it starts");
    }
  };

  const checkPolygon = (coords: unknown, path: string) => {
    if (!Array.isArray(coords) || coords.length === 0) {
      fail(path, "must be a list of rings");
      return;
    }
    coords.forEach((ring, i) => {
      checkRing(ring, join(path, i));
    });
  };

  const checkGeometry = (geometry: unknown, path: string) => {
    if (!isRecord(geometry)) {
      fail(path, "must be a GeoJSON Polygon or MultiPolygon");
      return;
    }
    extraKeys(geometry, ["type", "coordinates"], path);
    const coordsPath = join(path, "coordinates");
    if (geometry.type === "Polygon") {
      checkPolygon(geometry.coordinates, coordsPath);
    } else if (geometry.type === "MultiPolygon") {
      const polygons = geometry.coordinates;
      if (!Array.isArray(polygons) || polygons.length === 0) {
        fail(coordsPath, "must be a list of polygons");
      } else {
        polygons.forEach((p, i) => {
          checkPolygon(p, join(coordsPath, i));
        });
      }
    } else {
      fail(join(path, "type"), "must be Polygon or MultiPolygon");
    }
  };

  const checkLeaf = (node: Record<string, unknown>, path: string) => {
    conditions += 1;
    const op = node.op;
    // Own keys only: `in` would also find "constructor", "toString", … (D-113).
    if (typeof op !== "string" || !Object.hasOwn(LEAF_KEYS, op)) {
      fail(join(path, "op"), "is not a known operator");
      return;
    }
    extraKeys(node, LEAF_KEYS[op] ?? [], path);
    if (op === "intersects") {
      checkGeometry(node.geometry, join(path, "geometry"));
      return;
    }
    const attr = node.attr;
    if (typeof attr !== "string" || attr.length === 0) {
      fail(join(path, "attr"), "must name an attribute");
      return;
    }
    const kind = byName.get(attr);
    if (kind === undefined) {
      fail(join(path, "attr"), `“${attr}” is not an attribute of this layer`);
      return;
    }
    if (!OPERATORS[kind].includes(op as RowRuleOp)) {
      fail(join(path, "op"), `cannot be used on “${attr}”`);
      return;
    }
    if (op === "in" || op === "not_in") {
      const values = node.values;
      if (!Array.isArray(values) || values.length === 0) {
        fail(join(path, "values"), "must list at least one value");
      } else if (values.length > ROW_RULE_LIMITS.values) {
        fail(join(path, "values"), `must list at most ${ROW_RULE_LIMITS.values} values`);
      } else {
        values.forEach((v, i) => {
          const problem = valueProblem(kind, v);
          if (problem) fail(join(join(path, "values"), i), problem);
        });
      }
    } else if (op === "contains") {
      const v = node.value;
      if (typeof v !== "string" || v.length === 0 || v.length > ROW_RULE_LIMITS.containsLength) {
        fail(
          join(path, "value"),
          `must be text of 1 to ${ROW_RULE_LIMITS.containsLength} characters`,
        );
      }
    } else if (op !== "is_null" && op !== "not_null") {
      if (!Object.hasOwn(node, "value")) {
        fail(join(path, "value"), "is required");
      } else {
        const problem = valueProblem(kind, node.value);
        if (problem) fail(join(path, "value"), problem);
      }
    }
  };

  const walk = (node: unknown, path: string, depth: number) => {
    if (!isRecord(node)) {
      fail(path, "must be a condition or a group");
      return;
    }
    if (depth > ROW_RULE_LIMITS.depth) {
      fail(path, `nests deeper than ${ROW_RULE_LIMITS.depth} levels`);
      return;
    }
    for (const group of ["all", "any"] as const) {
      if (Object.hasOwn(node, group)) {
        extraKeys(node, [group], path);
        const items = node[group];
        if (!Array.isArray(items) || items.length === 0) {
          fail(join(path, group), "must hold at least one condition");
          return;
        }
        items.forEach((item, i) => {
          walk(item, join(join(path, group), i), depth + 1);
        });
        return;
      }
    }
    if (Object.hasOwn(node, "not")) {
      extraKeys(node, ["not"], path);
      walk(node.not, join(path, "not"), depth + 1);
      return;
    }
    checkLeaf(node, path);
  };

  walk(value, "", 1);
  if (conditions > ROW_RULE_LIMITS.conditions) {
    fail("", `has ${conditions} conditions; at most ${ROW_RULE_LIMITS.conditions} are allowed`);
  }
  if (vertices > ROW_RULE_LIMITS.vertices) {
    fail("", `has ${vertices} polygon positions; at most ${ROW_RULE_LIMITS.vertices} are allowed`);
  }
  return errors.length ? { ok: false, errors } : { ok: true, rule: value as RowRule };
}

/** The fields that a rule reads, some more than once. */
export function ruleFields(where: RowRule): string[] {
  if ("all" in where) return where.all.flatMap(ruleFields);
  if ("any" in where) return where.any.flatMap(ruleFields);
  if ("not" in where) return ruleFields(where.not);
  return "attr" in where ? [where.attr] : [];
}

const SYMBOLS: Record<RowRuleCompare["op"], string> = {
  eq: "is",
  ne: "is not",
  lt: "<",
  le: "≤",
  gt: ">",
  ge: "≥",
};

function constant(value: string | number | boolean): string {
  return typeof value === "string" ? `“${value}”` : String(value);
}

function isGroup(rule: RowRule): boolean {
  return ("all" in rule && rule.all.length > 1) || ("any" in rule && rule.any.length > 1);
}

function area(rule: RowRuleIntersects): string {
  const n = rule.geometry.type === "Polygon" ? 1 : rule.geometry.coordinates.length;
  return n === 1
    ? "the geometry intersects the given area"
    : `the geometry intersects one of ${n} given areas`;
}

/**
 * A rule in plain words, e.g. `region is “West” and population ≥ 1000`.
 * Nested groups are parenthesised. The rule must be valid.
 */
export function describeRowRule(rule: RowRule): string {
  const inner = (r: RowRule) => (isGroup(r) ? `(${describeRowRule(r)})` : describeRowRule(r));
  if ("all" in rule) return rule.all.map(inner).join(" and ");
  if ("any" in rule) return rule.any.map(inner).join(" or ");
  if ("not" in rule) return `not (${describeRowRule(rule.not)})`;
  switch (rule.op) {
    case "intersects":
      return area(rule);
    case "is_null":
      return `${rule.attr} is empty`;
    case "not_null":
      return `${rule.attr} is not empty`;
    case "contains":
      return `${rule.attr} contains ${constant(rule.value)}`;
    case "in":
      return `${rule.attr} is one of ${rule.values.map(constant).join(", ")}`;
    case "not_in":
      return `${rule.attr} is none of ${rule.values.map(constant).join(", ")}`;
    default:
      return `${rule.attr} ${SYMBOLS[rule.op]} ${constant(rule.value)}`;
  }
}
