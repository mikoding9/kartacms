/**
 * The settings of an installed tool (D-260) as somebody fills them in. A value is kept as
 * it is sent; a list of numbers or texts is kept as the text it is typed as.
 */
import { fieldParam, type ToolManifest, type ToolParam } from "@karta/job-types/tool";

/** Numbers stand after each other, texts may hold a comma and have a line each. */
export const isTyped = (param: ToolParam): boolean =>
  param.type === "array" && !fieldParam(param) && !("enum" in param.items && param.items.enum);

const typedItem = (type: "string" | "integer" | "number" | "boolean", text: string): unknown => {
  if (type === "string") return text;
  if (type === "boolean")
    return /^(yes|true)$/i.test(text) || (/^(no|false)$/i.test(text) ? false : text);
  return Number.isFinite(Number(text)) ? Number(text) : text;
};

/** The value to send; what can't be read stays a text, which the check refuses. */
export function paramValue(param: ToolParam, value: unknown): unknown {
  if (param.type !== "array" || typeof value !== "string") return value;
  const { type } = param.items;
  return value
    .split(type === "string" ? "\n" : /[\s,;]+/)
    .map((item) => item.trim())
    .filter((item) => item !== "")
    .map((item) => typedItem(type, item));
}

/** A value for people: "50, 60", "Yes". */
export function valueText(value: unknown): string {
  if (Array.isArray(value)) return value.length === 0 ? "none" : value.map(valueText).join(", ");
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (value === null || value === undefined) return "none";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

/** The text of a list, as it is typed. */
export const listDraft = (param: ToolParam, value: unknown): string =>
  Array.isArray(value)
    ? value.map(String).join(param.type === "array" && param.items.type === "string" ? "\n" : ", ")
    : typeof value === "string"
      ? value
      : "";

/** The settings that name a field of this input are left out: it is another layer now. */
export function withoutFieldsOf(
  manifest: ToolManifest,
  input: string,
  params: Record<string, unknown>,
  names: ReadonlySet<string>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(params).flatMap(([key, value]) => {
      const param = manifest.params.properties[key];
      if (!param || fieldParam(param)?.input !== input) return [[key, value]];
      if (!Array.isArray(value)) return names.has(String(value)) ? [[key, value]] : [];
      const kept = value.filter((name) => names.has(String(name)));
      return kept.length > 0 ? [[key, kept]] : [];
    }),
  );
}
