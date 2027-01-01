/**
 * The check of a custom tool's manifest (D-260): tools/tool_manifest.schema.json, then the
 * numbered rules of README.md there. A module of its own, since the panel doesn't need it.
 */
import { isRecord, utf8Length } from "./json.ts";
import { characters, fieldParam, isNumber, paramProblems, type ToolManifest } from "./tool.ts";

const MANIFEST_BYTES = 65_536;
const TOOL_NAME = /^[a-z][a-z0-9-]{0,62}$/;
const NAME = /^[a-z][a-z0-9_]{0,62}$/;

/** What is wrong with a value, each after its path. */
type Check = (value: unknown) => string[];

const text =
  (min: number, max: number, pattern?: RegExp): Check =>
  (value) =>
    typeof value === "string" &&
    characters(value) >= min &&
    characters(value) <= max &&
    (pattern?.test(value) ?? true)
      ? []
      : [
          `: must be ${pattern ? "a name of a-z, 0-9 and _ or -" : `text of ${min} to ${max} characters`}`,
        ];
const oneOf =
  (...values: unknown[]): Check =>
  (value) =>
    values.includes(value) ? [] : [`: must be ${values.join(" or ")}`];
const number: Check = (value) => (isNumber(value) ? [] : [": must be a number"]);
const whole =
  (min: number, max: number): Check =>
  (value) =>
    Number.isInteger(value) && (value as number) >= min && (value as number) <= max
      ? []
      : [`: must be a whole number from ${min} to ${max}`];
const bool: Check = (value) => (typeof value === "boolean" ? [] : [": must be true or false"]);
const list =
  (item: Check, min: number, max: number, unique = false): Check =>
  (value) => {
    if (!Array.isArray(value)) return [": must be a list"];
    if (value.length < min || value.length > max) return [`: must have ${min} to ${max} items`];
    if (unique && new Set(value).size < value.length) return [": has the same item twice"];
    return value.flatMap((each, i) => item(each).map((problem) => `[${i}]${problem}`));
  };
const object =
  (members: Record<string, Check>, required: readonly string[]): Check =>
  (value) => {
    if (!isRecord(value)) return [": must be an object"];
    return [
      ...required.filter((key) => !Object.hasOwn(value, key)).map((key) => `.${key}: is missing`),
      ...Object.entries(value).flatMap(([key, each]) => {
        const member = Object.hasOwn(members, key) ? members[key] : undefined;
        if (!member) return [`.${key}: is not known`];
        return member(each).map((problem) => `.${key}${problem}`);
      }),
    ];
  };

const described = { title: text(1, 200), description: text(0, 2000) };
const geometry = oneOf("point", "line", "polygon");
const fieldType = oneOf("text", "integer", "number", "boolean", "date", "timestamp");
const numberParam = {
  ...described,
  type: oneOf("integer", "number"),
  enum: list(number, 1, 100, true),
  default: number,
  minimum: number,
  maximum: number,
  exclusiveMinimum: number,
  exclusiveMaximum: number,
};
const PARAMS: Record<string, Record<string, Check>> = {
  string: {
    ...described,
    type: oneOf("string"),
    enum: list(text(0, 200), 1, 100, true),
    default: text(0, 1000),
    minLength: whole(0, 1000),
    maxLength: whole(0, 1000),
    "x-karta-field": object({ input: text(1, 63, NAME), types: list(fieldType, 1, 6, true) }, [
      "input",
    ]),
  },
  integer: numberParam,
  number: numberParam,
  boolean: { ...described, type: oneOf("boolean"), default: bool },
};
const scalarParam: Check = (value) => {
  const type = isRecord(value) ? value.type : undefined;
  const members = typeof type === "string" && Object.hasOwn(PARAMS, type) && PARAMS[type];
  return members ? object(members, ["type"])(value) : [".type: is not one that a setting can have"];
};
const listParam = object(
  {
    ...described,
    type: oneOf("array"),
    items: scalarParam,
    minItems: whole(0, 1000),
    maxItems: whole(1, 1000),
    uniqueItems: bool,
    default: list(() => [], 0, 1000),
  },
  ["type", "items", "maxItems"],
);
const properties: Check = (value) => {
  if (!isRecord(value)) return [": must be an object"];
  const entries = Object.entries(value);
  if (entries.length > 50) return [": must have at most 50 settings"];
  return entries.flatMap(([name, param]) => {
    if (!NAME.test(name)) return [`.${name}: is not a name of a-z, 0-9 and _`];
    const check = isRecord(param) && param.type === "array" ? listParam : scalarParam;
    return check(param).map((problem) => `.${name}${problem}`);
  });
};
const manifestShape = object(
  {
    contract: oneOf(1),
    name: text(1, 63, TOOL_NAME),
    version: text(1, 64),
    image: text(1, 512),
    ...described,
    inputs: list(
      object(
        {
          name: text(1, 63, NAME),
          kind: oneOf("vector", "raster"),
          geometry,
          ...described,
          required: bool,
          whenAbsent: text(1, 500),
        },
        ["name", "kind"],
      ),
      1,
      10,
    ),
    params: object(
      {
        type: oneOf("object"),
        additionalProperties: oneOf(false),
        required: list(text(0, Number.POSITIVE_INFINITY), 0, 50, true),
        properties,
      },
      ["type", "additionalProperties", "properties"],
    ),
    output: object(
      {
        geometry,
        keepsFieldsOf: text(1, 63, NAME),
        fields: list(
          object({ name: text(1, 63, NAME), type: fieldType, ...described }, ["name", "type"]),
          0,
          100,
        ),
      },
      ["geometry", "fields"],
    ),
  },
  ["contract", "name", "version", "title", "inputs", "params", "output"],
);

/** The rules that a JSON Schema can't express: tools/README.md. */
function ruleProblems({ inputs, params, output }: ToolManifest): string[] {
  const problems: string[] = [];
  const twice = (names: string[]) => new Set(names).size < names.length;
  if (twice(inputs.map((input) => input.name))) problems.push("inputs: two have the same name");
  if (twice(output.fields.map((f) => f.name)))
    problems.push("output.fields: two have the same name");
  if (inputs[0]?.kind !== "vector" || inputs[0].required === false) {
    problems.push("inputs[0]: must be a vector input that is required");
  }
  inputs.forEach((input, i) => {
    if (input.kind === "raster" && input.geometry !== undefined) {
      problems.push(`inputs[${i}].geometry: only a vector input has one`);
    }
    if (input.required !== false && input.whenAbsent !== undefined) {
      problems.push(`inputs[${i}].whenAbsent: only an optional input has it`);
    }
  });
  const vector = (name: string) =>
    inputs.find((input) => input.name === name && input.kind === "vector");
  const required = params.required ?? [];
  for (const name of required) {
    if (!Object.hasOwn(params.properties, name)) {
      problems.push(`params.required: there is no setting ${name}`);
    }
  }
  if (output.keepsFieldsOf !== undefined && !vector(output.keepsFieldsOf)) {
    problems.push("output.keepsFieldsOf: must be a vector input");
  }
  for (const [name, param] of Object.entries(params.properties)) {
    if (inputs.some((input) => input.name === name)) {
      problems.push(`params.properties.${name}: an input has this name`);
    }
    const at = `params.properties.${name}`;
    const field = fieldParam(param);
    const input = field && vector(field.input);
    if (field && !input) problems.push(`${at}: names a field of what isn't a vector input`);
    if (input?.required === false && required.includes(name)) {
      problems.push(`${at}: can't be required, since its input is optional`);
    }
    for (const each of param.type === "array" ? [param, param.items] : [param]) {
      const values = "enum" in each && each.enum ? [...each.enum] : [];
      const fits =
        values.every((value) => paramProblems(each, value, "").length === 0) &&
        (each.default === undefined || paramProblems(each, each.default, "").length === 0);
      if (!fits) problems.push(`${at}: a default or a choice is outside its own limits`);
    }
  }
  return problems;
}

/** What is wrong with a tool's manifest; nothing: it is a `ToolManifest`. */
export function manifestProblems(value: unknown): string[] {
  const problems = manifestShape(value).map((problem) => problem.replace(/^\./, ""));
  if (problems.length > 0) return problems;
  if (utf8Length(JSON.stringify(value)) > MANIFEST_BYTES) return ["The manifest is over 64 KB"];
  return ruleProblems(value as ToolManifest);
}
