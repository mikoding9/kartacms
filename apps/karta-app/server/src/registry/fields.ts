/**
 * Field settings (D-158): how a layer's attributes are shown, by column name.
 * Presentation only. A stored entry that no longer fits is ignored where it is
 * read, never refused: its column may come back with a later Refresh.
 */
import { type AttributeKind, attributeKind } from "@karta/job-types/row-rule";
import { z } from "zod";
import type { FieldFormat, LayerAttribute, LayerField } from "../db/schema.js";
import { named } from "../openapi/schemas.js";
import { isCacheable, type Layer } from "./layers.js";

/** Text of 1 to `max` characters. */
const text = (what: string, max: number) => {
  const message = `the ${what} must be 1 to ${max} characters.`;
  return z.string(message).min(1, message).max(max, message);
};
/** The same, trimmed first. */
const trimmed = (what: string, max: number) => {
  const message = `the ${what} must be 1 to ${max} characters.`;
  return z.string(message).trim().min(1, message).max(max, message);
};
const DECIMALS = "decimals must be a whole number from 0 to 10.";

const FormatSchema = z
  .strictObject({
    decimals: z.number(DECIMALS).int(DECIMALS).min(0, DECIMALS).max(10, DECIMALS).optional().meta({
      description: "Numbers: digits after the decimal point.",
    }),
    thousands: z
      .boolean("thousands must be true or false.")
      .optional()
      .meta({ description: "Numbers: group thousands, the reader's way." }),
    // Not trimmed: " ha" needs its space.
    prefix: text("prefix", 20).optional().meta({ description: "Numbers: before the value." }),
    suffix: text("suffix", 20)
      .optional()
      .meta({ description: 'Numbers: after the value, such as " ha". Spaces are kept.' }),
    date: z
      .enum(["short", "medium", "long", "iso"], "date must be short, medium, long or iso.")
      .optional()
      .meta({ description: "Dates and timestamps." }),
  })
  .meta({ description: "Only the keys that suit the attribute's type." });

const settingsShape = {
  label: trimmed("label", 100).optional().meta({ description: "Shown in place of the name." }),
  description: trimmed("description", 500).optional(),
  popup: z.boolean("popup must be true or false.").optional().meta({
    description:
      "False: left out of popups. The attribute is still in tiles, the API and exports (D-158).",
  }),
  format: FormatSchema.optional(),
  display: z
    .enum(["link", "image"], "display must be link or image.")
    .optional()
    .meta({ description: "Text attributes: show an address as a link or an image (D-159)." }),
};

/** One entry of `fields` in a request. */
export const LayerFieldSchema = z.strictObject({ name: z.string().min(1), ...settingsShape });

/** The same in answers: requests refuse unknown keys, so the two documents differ. */
export const LayerFieldJson = named(
  "LayerField",
  "How one attribute is shown (D-158). Absent keys mean the default.",
  LayerFieldSchema,
);

/** A field as a map's style has it: with its attribute's kind. */
export const FieldViewSchema = z.strictObject({
  name: z.string(),
  kind: z.enum([
    "number",
    "text",
    "boolean",
    "date",
    "timestamp",
    "timestamptz",
    "uuid",
    "other",
  ] satisfies AttributeKind[]),
  ...settingsShape,
});

export type FieldView = { name: string; kind: AttributeKind } & Omit<LayerField, "name">;

type FieldsLayer = Pick<Layer, "attributes" | "geometryColumn">;

/** The attributes that can have settings: all but the geometry column. */
function settable(layer: FieldsLayer): Map<string, AttributeKind> {
  return new Map(
    layer.attributes
      .filter((a) => a.name !== layer.geometryColumn)
      .map((a) => [a.name, attributeKind(a.type)]),
  );
}

/** Whether a key of `format` applies to attributes of this kind. */
function formatApplies(key: keyof FieldFormat, kind: AttributeKind): boolean {
  if (key === "date") return kind === "date" || kind === "timestamp" || kind === "timestamptz";
  return kind === "number";
}

export interface FieldsProblem {
  message: string;
  attribute?: string;
}

const NOT_VECTOR = "Only vector layers from a table or an upload have field settings.";

/** Why a list of field settings is refused; undefined when it is fine. */
export function fieldsProblem(
  layer: FieldsLayer & Pick<Layer, "kind" | "sourceType">,
  fields: readonly LayerField[],
): FieldsProblem | undefined {
  // Clearing is always fine.
  if (fields.length === 0) return undefined;
  if (!isCacheable(layer)) return { message: NOT_VECTOR };
  const kinds = settable(layer);
  const seen = new Set<string>();
  for (const { name, format, display } of fields) {
    const refuse = (why: string): FieldsProblem => ({
      message: `“${name}” ${why}`,
      attribute: name,
    });
    if (name === layer.geometryColumn) return refuse("is the geometry: it has no field settings.");
    const kind = kinds.get(name);
    if (!kind) return refuse("is not an attribute of the layer.");
    if (seen.has(name)) return refuse("is listed twice.");
    seen.add(name);
    for (const key of Object.keys(format ?? {}) as (keyof FieldFormat)[]) {
      if (!formatApplies(key, kind)) {
        return refuse(
          `cannot have the format “${key}”: it is for ${key === "date" ? "dates and timestamps" : "numbers"}.`,
        );
      }
    }
    if (display && kind !== "text") {
      return refuse(
        `cannot be shown as ${display === "link" ? "a link" : "an image"}: only text can.`,
      );
    }
  }
  return undefined;
}

/** Why an attribute cannot head popups; undefined when it can. */
export function popupTitleProblem(
  layer: FieldsLayer & Pick<Layer, "kind" | "sourceType">,
  name: string | null,
): string | undefined {
  if (name === null) return undefined;
  if (!isCacheable(layer)) return NOT_VECTOR;
  if (settable(layer).has(name)) return undefined;
  return `“${name}” cannot be the popup title: it is not an attribute of the layer.`;
}

/**
 * The 400 for a body whose `fields` or `popupTitle` has the wrong shape; other
 * shape errors come first and stay `invalid_body`.
 */
export function fieldsBodyProblem(
  error: z.ZodError,
  raw: unknown,
): (FieldsProblem & { error: string }) | undefined {
  const issue = error.issues[0];
  if (!issue || !error.issues.every((i) => i.path[0] === "fields" || i.path[0] === "popupTitle")) {
    return undefined;
  }
  if (issue.path[0] === "popupTitle") {
    return {
      error: "invalid_popup_title",
      message: "popupTitle must be an attribute's name or null.",
    };
  }
  const index = issue.path[1];
  const list = (raw as { fields?: unknown }).fields;
  const entry = Array.isArray(list) && typeof index === "number" ? list[index] : undefined;
  const name = (entry as { name?: unknown } | null | undefined)?.name;
  if (typeof name !== "string" || !name) {
    const where = typeof index === "number" ? `fields[${index}]: ` : "fields: ";
    return { error: "invalid_fields", message: `${where}${issue.message}` };
  }
  return { error: "invalid_fields", message: `“${name}”: ${issue.message}`, attribute: name };
}

/**
 * The settings that apply now, in order: entries whose attribute is gone are
 * left out, and so are formats and displays that no longer fit its type.
 */
export function fieldViews(layer: FieldsLayer & Pick<Layer, "fields">): FieldView[] {
  const kinds = settable(layer);
  return layer.fields.flatMap(({ name, format, display, ...rest }): FieldView[] => {
    const kind = kinds.get(name);
    if (!kind) return [];
    const fits = Object.entries(format ?? {}).filter(([key]) =>
      formatApplies(key as keyof FieldFormat, kind),
    );
    return [
      {
        name,
        kind,
        ...rest,
        ...(fits.length > 0 ? { format: Object.fromEntries(fits) as FieldFormat } : {}),
        ...(display && kind === "text" ? { display } : {}),
      },
    ];
  });
}

/** The attribute that heads popups, or null when none is set or it is gone. */
export function popupTitleOf(layer: FieldsLayer & Pick<Layer, "popupTitle">): string | null {
  return layer.popupTitle !== null && settable(layer).has(layer.popupTitle)
    ? layer.popupTitle
    : null;
}

export interface DescribedAttribute extends LayerAttribute {
  label: string | null;
  description: string | null;
}

/** The attributes in display order: configured ones first, then the rest in table order. */
export function describedAttributes(
  attributes: readonly LayerAttribute[],
  fields: readonly LayerField[],
): DescribedAttribute[] {
  const byName = new Map(attributes.map((a) => [a.name, a]));
  const settings = new Map(fields.map((f) => [f.name, f]));
  const configured = fields.flatMap((f) => byName.get(f.name) ?? []);
  return [...configured, ...attributes.filter((a) => !settings.has(a.name))].map((a) => ({
    name: a.name,
    type: a.type,
    label: settings.get(a.name)?.label ?? null,
    description: settings.get(a.name)?.description ?? null,
  }));
}
