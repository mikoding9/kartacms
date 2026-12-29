/** Custom tools, experimental (D-255): tools/tool_manifest.schema.json, and README.md there. */
import { isRecord } from "./json.ts";

export type ToolFieldType = "text" | "integer" | "number" | "boolean" | "date" | "timestamp";

export interface ToolInput {
  name: string;
  kind: "vector" | "raster";
  geometry?: "point" | "line" | "polygon";
  title?: string;
  description?: string;
  /** Default true. */
  required?: boolean;
  /** What it means for the result when this optional input isn't given. */
  whenAbsent?: string;
}

interface Described {
  title?: string;
  description?: string;
}
export interface ToolStringParam extends Described {
  type: "string";
  enum?: string[];
  default?: string;
  minLength?: number;
  maxLength?: number;
  /** The value is the name of a field of this vector input. */
  "x-karta-field"?: { input: string; types?: ToolFieldType[] };
}
export interface ToolNumberParam extends Described {
  type: "integer" | "number";
  enum?: number[];
  default?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
}
export interface ToolBooleanParam extends Described {
  type: "boolean";
  default?: boolean;
}
export type ToolScalarParam = ToolStringParam | ToolNumberParam | ToolBooleanParam;
export interface ToolListParam extends Described {
  type: "array";
  items: ToolScalarParam;
  minItems?: number;
  maxItems: number;
  uniqueItems?: boolean;
  default?: unknown[];
}
export type ToolParam = ToolScalarParam | ToolListParam;

export interface ToolManifest {
  contract: 1;
  name: string;
  version: string;
  image?: string;
  title: string;
  description?: string;
  /** The first is the recipe's result so far. */
  inputs: ToolInput[];
  params: {
    type: "object";
    additionalProperties: false;
    required?: string[];
    properties: Record<string, ToolParam>;
  };
  output: {
    geometry: "point" | "line" | "polygon";
    keepsFieldsOf?: string;
    fields: (Described & { name: string; type: ToolFieldType })[];
  };
}

// ---------------------------------------------------------------------------
// Parameters. Pure, as everything here: the panel runs it while somebody fills in the form.

export interface ToolProblem {
  /** Where, e.g. `count` or `codes[0]`; empty for the whole. */
  path: string;
  message: string;
}

/** A text without its own maxLength. */
const MAX_TEXT = 1000;

export const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** As JSON Schema counts: characters, not UTF-16 units. */
export const characters = (text: string) => [...text].length;

function scalarProblem(param: ToolScalarParam, value: unknown): string | undefined {
  if (param.type === "boolean") return typeof value === "boolean" ? undefined : "Choose yes or no.";
  if (param.type === "string") {
    if (typeof value !== "string") return "Must be text.";
    const length = characters(value);
    const { minLength = 0, maxLength = MAX_TEXT } = param;
    if (length < minLength) {
      return length === 0 ? "Enter a value." : `Enter at least ${minLength} characters.`;
    }
    if (length > maxLength) return `Enter at most ${maxLength} characters.`;
  } else {
    if (!isNumber(value)) return "Must be a number.";
    if (param.type === "integer" && !Number.isInteger(value)) return "Must be a whole number.";
    const { minimum, maximum, exclusiveMinimum, exclusiveMaximum } = param;
    if (minimum !== undefined && value < minimum) return `Must be at least ${minimum}.`;
    if (maximum !== undefined && value > maximum) return `Must be at most ${maximum}.`;
    if (exclusiveMinimum !== undefined && value <= exclusiveMinimum) {
      return `Must be more than ${exclusiveMinimum}.`;
    }
    if (exclusiveMaximum !== undefined && value >= exclusiveMaximum) {
      return `Must be less than ${exclusiveMaximum}.`;
    }
  }
  if (param.enum && !(param.enum as unknown[]).includes(value)) return "Choose one of the list.";
  return undefined;
}

/** What is wrong with one parameter's value. */
export function paramProblems(param: ToolParam, value: unknown, path: string): ToolProblem[] {
  if (param.type !== "array") {
    const message = scalarProblem(param, value);
    return message === undefined ? [] : [{ path, message }];
  }
  if (!Array.isArray(value)) return [{ path, message: "Must be a list." }];
  const { minItems = 0, maxItems } = param;
  if (value.length < minItems) return [{ path, message: `Give at least ${minItems}.` }];
  if (value.length > maxItems) return [{ path, message: `Give at most ${maxItems}.` }];
  const problems = value.flatMap((item, i) => paramProblems(param.items, item, `${path}[${i}]`));
  if (param.uniqueItems && new Set(value).size < value.length) {
    problems.push({ path, message: "The same value is there twice." });
  }
  return problems;
}

/** Checks a step's parameters. `params` is what the tool gets: with the defaults. */
export function checkParams(
  manifest: Pick<ToolManifest, "params">,
  value: unknown,
): { params: Record<string, unknown>; problems: ToolProblem[] } {
  if (!isRecord(value))
    return { params: {}, problems: [{ path: "", message: "Must be an object." }] };
  const { properties, required = [] } = manifest.params;
  const problems: ToolProblem[] = [];
  for (const name of Object.keys(value)) {
    if (!Object.hasOwn(properties, name)) {
      problems.push({ path: name, message: "The tool has no such setting." });
    }
  }
  const params = Object.fromEntries(
    Object.entries(properties).flatMap(([name, param]) => {
      if (Object.hasOwn(value, name)) {
        problems.push(...paramProblems(param, value[name], name));
        return [[name, value[name]]];
      }
      if (param.default !== undefined) return [[name, param.default]];
      if (required.includes(name)) {
        const field = param.type === "string" && param["x-karta-field"];
        problems.push({ path: name, message: field ? "Choose a field." : "Enter a value." });
      }
      return [];
    }),
  );
  return { params, problems };
}

/** What says that a parameter, or each value of its list, names a field. */
export function fieldParam(param: ToolParam): ToolStringParam["x-karta-field"] {
  const scalar = param.type === "array" ? param.items : param;
  return scalar.type === "string" ? scalar["x-karta-field"] : undefined;
}
