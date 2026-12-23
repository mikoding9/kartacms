/**
 * CQL2 JSON (D-162), from a request or from `cql2-text.ts`, checked against the
 * layer and turned into a filter tree. Only the classes kartaCMS advertises are
 * understood; anything else is refused, unknown members included, so a filter
 * is never read as wider than it was written.
 */
import { attributeKind, ROW_RULE_LIMITS } from "@karta/job-types/row-rule";
import type { ParsedCrs } from "../data/crs.js";
import {
  attributeValue,
  boxOf,
  isNumberText,
  ParamError,
  type ParamLayer,
  queryableAttributes,
} from "../data/params.js";
import type { LayerAttribute } from "../db/schema.js";
import { NumberText } from "./json.js";
import {
  FILTER_MAX_DEPTH,
  type FilterGeometry,
  type FilterNode,
  type FilterValue,
} from "./types.js";

const COMPARISONS = {
  "=": "eq",
  "<>": "ne",
  "<": "lt",
  "<=": "le",
  ">": "gt",
  ">=": "ge",
} as const;

type Members = Record<string, unknown>;

function isObject(value: unknown): value is Members {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof NumberText)
  );
}

function show(value: unknown): string {
  let text: string;
  try {
    text =
      typeof value === "string"
        ? value
        : value instanceof NumberText
          ? value.text
          : (JSON.stringify(value) ?? "nothing");
  } catch {
    // Nested too deep to write out.
    text = "…";
  }
  return `“${text.length > 40 ? `${text.slice(0, 40)}…` : text}”`;
}

/** A number of a geometry, exact enough as a double; undefined for anything else. */
function coordinate(value: unknown): number | undefined {
  const number = value instanceof NumberText ? Number(value.text) : value;
  return typeof number === "number" && Number.isFinite(number) ? number : undefined;
}

/** Refuses members beside the expected ones: `{"op", "args"}`, a GeoJSON object, a constant. */
function onlyMembers(node: Members, allowed: readonly string[]): void {
  for (const key of Object.keys(node)) {
    if (!allowed.includes(key))
      throw new ParamError(`The filter has an unknown member ${show(key)}.`);
  }
}

/** A CQL2 JSON expression as a filter tree; throws `ParamError`. */
export function filterFromCql2(expression: unknown, layer: ParamLayer, crs: ParsedCrs): FilterNode {
  const attributes = new Map(queryableAttributes(layer).map((a) => [a.name, a]));
  let conditions = 0;
  let vertices = 0;

  const isGeometryName = (name: unknown) =>
    layer.geometryColumn !== null && name === layer.geometryColumn;

  const propertyName = (value: unknown): string | undefined => {
    if (!isObject(value) || !Object.hasOwn(value, "property")) return undefined;
    onlyMembers(value, ["property"]);
    if (typeof value.property !== "string") throw new ParamError("“property” must be a name.");
    return value.property;
  };

  const attribute = (value: unknown): LayerAttribute => {
    const name = propertyName(value);
    if (name === undefined) {
      throw new ParamError(
        isObject(value) && Object.hasOwn(value, "op")
          ? `${show(value.op)} is not supported on an attribute.`
          : "A condition starts with an attribute: put it before the constant.",
      );
    }
    const found = attributes.get(name);
    if (found) return found;
    if (isGeometryName(name)) {
      throw new ParamError(`${show(name)} is the geometry: use S_INTERSECTS or IS NULL.`);
    }
    throw new ParamError(
      `${show(name)} is not a queryable of this collection. Names are case-sensitive.`,
    );
  };

  /** A constant that suits the attribute. */
  const constant = (a: LayerAttribute, value: unknown): FilterValue => {
    const kind = attributeKind(a.type);
    const name = show(a.name);
    if (value instanceof NumberText) {
      if (kind !== "number") {
        throw new ParamError(
          kind === "text" || kind === "uuid"
            ? `${name} is text: write the value as text, in quotes.`
            : `${name} cannot be compared with a number.`,
        );
      }
      if (isNumberText(value.text)) return value.text;
      throw new ParamError(`${show(value)} is out of range.`);
    }
    if (typeof value === "boolean") {
      if (kind === "boolean") return value;
      throw new ParamError(`${name} cannot be compared with true or false.`);
    }
    if (typeof value === "string") {
      if (kind === "number") throw new ParamError(`${name} is a number: write it without quotes.`);
      if (kind === "boolean") {
        throw new ParamError(`${name} is true or false: write it without quotes.`);
      }
      return attributeValue(a, value);
    }
    if (isObject(value)) {
      if (Object.hasOwn(value, "date")) {
        onlyMembers(value, ["date"]);
        if (kind !== "date") {
          throw new ParamError(
            kind === "timestamp" || kind === "timestamptz"
              ? `${name} is a date and time: use TIMESTAMP('2024-05-01T00:00:00Z').`
              : `${name} is not a date.`,
          );
        }
        if (typeof value.date === "string") return attributeValue(a, value.date);
        throw new ParamError("“date” must be text, as YYYY-MM-DD.");
      }
      if (Object.hasOwn(value, "timestamp")) {
        onlyMembers(value, ["timestamp"]);
        if (kind !== "timestamp" && kind !== "timestamptz") {
          throw new ParamError(
            kind === "date"
              ? `${name} is a date without a time: use DATE('2024-05-01').`
              : `${name} is not a date and time.`,
          );
        }
        const text = value.timestamp;
        if (typeof text === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(text)) {
          return attributeValue(a, text);
        }
        throw new ParamError("A timestamp must be in UTC, as in 2024-05-01T12:00:00Z.");
      }
      if (Object.hasOwn(value, "property")) {
        throw new ParamError("Comparing two attributes is not supported.");
      }
      if (Object.hasOwn(value, "op")) {
        throw new ParamError(`${show(value.op)} is not supported in a comparison.`);
      }
    }
    throw new ParamError(`${name} must be compared with one constant.`);
  };

  const position = (value: unknown): number[] => {
    if (!Array.isArray(value) || value.length < 2 || value.length > 3) {
      throw new ParamError("A position in a geometry must be 2 or 3 numbers.");
    }
    const [x, y, z] = value.map(coordinate);
    if (x === undefined || y === undefined || (value.length === 3 && z === undefined)) {
      throw new ParamError("A geometry has a coordinate that is not a finite number.");
    }
    vertices += 1;
    if (vertices > ROW_RULE_LIMITS.vertices) {
      throw new ParamError(
        `The filter's geometries have too many positions; at most ${ROW_RULE_LIMITS.vertices} are allowed.`,
      );
    }
    // 2D only: the height is dropped.
    if (crs.latLon || crs.srid === 4326) {
      const [lon, lat] = crs.latLon ? [y, x] : [x, y];
      if (Math.abs(lon) > 180 || Math.abs(lat) > 90) {
        throw new ParamError(
          `The position ${x} ${y} is outside the range of ${
            crs.latLon ? "latitude and longitude" : "longitude and latitude"
          }, in that order.`,
        );
      }
    }
    return [x, y];
  };

  const list = <T>(value: unknown, min: number, what: string, item: (v: unknown) => T): T[] => {
    if (!Array.isArray(value) || value.length < min) {
      throw new ParamError(`${what} must be at least ${min}.`);
    }
    return value.map(item);
  };
  const line = (value: unknown) => list(value, 2, "The number of positions in a line", position);
  const ring = (value: unknown) => {
    const positions = list(value, 4, "The number of positions in a polygon's ring", position);
    const [first, last] = [positions[0], positions.at(-1)];
    if (first?.[0] !== last?.[0] || first?.[1] !== last?.[1]) {
      throw new ParamError("A polygon's ring must end where it starts.");
    }
    return positions;
  };
  const polygon = (value: unknown) => list(value, 1, "The number of rings in a polygon", ring);

  const geometry = (value: Members, nested = false): FilterGeometry => {
    const { type, coordinates } = value;
    if (type === "GeometryCollection" && !nested) {
      onlyMembers(value, ["type", "geometries", "bbox"]);
      const geometries = list(
        value.geometries,
        1,
        "The number of geometries in a collection",
        (g) => {
          if (isObject(g)) return geometry(g, true);
          throw new ParamError("A geometry collection must hold geometries.");
        },
      );
      return { type, geometries };
    }
    onlyMembers(value, ["type", "coordinates", "bbox"]);
    switch (type) {
      case "Point":
        return { type, coordinates: position(coordinates) };
      case "LineString":
        return { type, coordinates: line(coordinates) };
      case "MultiPoint":
        return {
          type,
          coordinates: list(coordinates, 1, "The number of points in a multipoint", position),
        };
      case "Polygon":
        return { type, coordinates: polygon(coordinates) };
      case "MultiLineString":
        return {
          type,
          coordinates: list(coordinates, 1, "The number of lines in a multilinestring", line),
        };
      case "MultiPolygon":
        return {
          type,
          coordinates: list(coordinates, 1, "The number of polygons in a multipolygon", polygon),
        };
      default:
        throw new ParamError(`${show(type)} is not a geometry type a filter can use here.`);
    }
  };

  const intersects = (args: unknown[]): FilterNode => {
    const [first, second] = args;
    // Either order: it means the same.
    const name = propertyName(first) ?? propertyName(second);
    const literal = propertyName(first) === undefined ? first : second;
    if (name === undefined || !isObject(literal) || propertyName(literal) !== undefined) {
      throw new ParamError("S_INTERSECTS takes the geometry attribute and one geometry.");
    }
    if (!isGeometryName(name)) {
      throw new ParamError(
        `${show(name)} is not the geometry of this collection${
          layer.geometryColumn ? `; it is ${show(layer.geometryColumn)}` : ""
        }.`,
      );
    }
    if (Object.hasOwn(literal, "op")) {
      throw new ParamError(`${show(literal.op)} is not supported in S_INTERSECTS.`);
    }
    if (Object.hasOwn(literal, "bbox") && !Object.hasOwn(literal, "type")) {
      onlyMembers(literal, ["bbox"]);
      const bbox = Array.isArray(literal.bbox) ? literal.bbox.map(coordinate) : [];
      if (!bbox.every((n) => n !== undefined)) {
        throw new ParamError("BBOX must be 4 or 6 comma-separated numbers.");
      }
      return { op: "meets_box", box: boxOf(bbox, crs, "BBOX"), crs };
    }
    return { op: "meets", geometry: geometry(literal), crs };
  };

  const count = (args: unknown[], n: number, op: string) => {
    if (args.length !== n) throw new ParamError(`${show(op)} takes ${n} arguments.`);
  };

  const leaf = (op: string, args: unknown[]): FilterNode => {
    if (Object.hasOwn(COMPARISONS, op)) {
      count(args, 2, op);
      const a = attribute(args[0]);
      const operator = COMPARISONS[op as keyof typeof COMPARISONS];
      return { op: "compare", attr: a.name, operator, value: constant(a, args[1]) };
    }
    switch (op) {
      case "isNull": {
        count(args, 1, op);
        if (isGeometryName(propertyName(args[0]))) return { op: "geometry_is_null" };
        return { attr: attribute(args[0]).name, op: "is_null" };
      }
      case "like": {
        count(args, 2, op);
        const a = attribute(args[0]);
        if (attributeKind(a.type) !== "text") {
          throw new ParamError(`${show(a.name)} is not text: LIKE cannot be used on it.`);
        }
        const pattern = args[1];
        if (typeof pattern !== "string") throw new ParamError("LIKE needs a pattern as text.");
        attributeValue(a, pattern);
        if (/(?:^|[^\\])(?:\\\\)*\\$/.test(pattern)) {
          throw new ParamError(
            "A LIKE pattern cannot end with a single backslash; write two for a backslash.",
          );
        }
        return { op: "like", attr: a.name, pattern };
      }
      case "between": {
        count(args, 3, op);
        const a = attribute(args[0]);
        if (attributeKind(a.type) !== "number") {
          throw new ParamError(
            `${show(a.name)} is not a number: BETWEEN takes numbers only; use >= and <=.`,
          );
        }
        const [low, high] = [constant(a, args[1]), constant(a, args[2])];
        return {
          all: [
            { op: "compare", attr: a.name, operator: "ge", value: low },
            { op: "compare", attr: a.name, operator: "le", value: high },
          ],
        };
      }
      case "in": {
        count(args, 2, op);
        const a = attribute(args[0]);
        const values = args[1];
        if (!Array.isArray(values) || values.length === 0) {
          throw new ParamError("IN needs at least one value.");
        }
        if (values.length > ROW_RULE_LIMITS.values) {
          throw new ParamError(`IN takes at most ${ROW_RULE_LIMITS.values} values.`);
        }
        const constants = values.map((v) => constant(a, v)) as [string, ...string[]];
        return { attr: a.name, op: "in", values: constants };
      }
      case "s_intersects":
        count(args, 2, op);
        return intersects(args);
      default:
        throw new ParamError(`${show(op)} is not supported in a filter.`);
    }
  };

  const walk = (node: unknown, depth: number): FilterNode => {
    const { op, args } = isObject(node) ? node : {};
    const group = op === "and" || op === "or" || op === "not";
    if (group && depth > FILTER_MAX_DEPTH) {
      throw new ParamError(`The filter nests deeper than ${FILTER_MAX_DEPTH} levels.`);
    }
    if (!group) {
      conditions += 1;
      if (conditions > ROW_RULE_LIMITS.conditions) {
        throw new ParamError(
          `The filter has too many conditions; at most ${ROW_RULE_LIMITS.conditions} are allowed.`,
        );
      }
    }
    if (typeof node === "boolean") return { op: "constant", value: node };
    if (!isObject(node) || typeof op !== "string" || !Array.isArray(args)) {
      throw new ParamError("A filter must be a condition: an object with “op” and “args”.");
    }
    onlyMembers(node, ["op", "args"]);
    if (!group) return leaf(op, args);
    if (op === "not") {
      count(args, 1, op);
      return { not: walk(args[0], depth + 1) };
    }
    if (args.length === 0) throw new ParamError(`${show(op)} needs at least one condition.`);
    const nodes = args.map((a) => walk(a, depth + 1));
    return op === "and" ? { all: nodes } : { any: nodes };
  };

  return walk(expression, 1);
}
