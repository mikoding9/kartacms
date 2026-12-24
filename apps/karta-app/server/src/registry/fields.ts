/**
 * Field settings (D-158): how a layer's attributes are shown, by column name.
 * Presentation only. A stored entry that no longer fits is ignored where it is
 * read, never refused: its column may come back with a later Refresh.
 */
import { TEMPLATE_LIMITS } from "@karta/job-types/address-template";
import { displayProblem, fittingDisplay } from "@karta/job-types/field-display";
import { fittingRules, labelledChoices, rulesProblem } from "@karta/job-types/form-rules";
import { type AttributeKind, attributeKind } from "@karta/job-types/row-rule";
import { z } from "zod";
import { featureIdOf } from "../data/query.js";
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

const RuleValue = z.union(
  [z.string(), z.number()],
  "a value must be text or a number, as the field's.",
);
const Bound = "Numbers, dates and timestamps (ISO 8601, with a time zone if the field has one).";

/** What suits the field's type, and the limits, are `rulesProblem`'s. */
const RulesSchema = z
  .strictObject({
    required: z
      .literal(true, "required must be true, or left out.")
      .optional()
      .meta({ description: "A value must be given; empty text is none." }),
    choices: z
      .array(z.strictObject({ value: RuleValue, label: z.string().optional() }))
      .optional()
      .meta({
        description:
          "Text and numbers: the only values allowed, at most 200, each with an optional label that popups and tables show in its place.",
      }),
    min: RuleValue.optional().meta({ description: `The least value. ${Bound}` }),
    max: RuleValue.optional().meta({ description: `The greatest value. ${Bound}` }),
    maxLength: z
      .number("maxLength must be a number.")
      .optional()
      .meta({ description: "Text: the most characters." }),
    default: z
      .union([z.string(), z.number(), z.boolean()], "default must be text, a number or a boolean.")
      .optional()
      .meta({ description: "For a new feature that doesn't say." }),
  })
  .meta({
    description:
      "What the field asks of an edit (D-180), on uploaded layers. Whole numbers above 2^53 are sent as text. A caller who neither edits nor manages the layer gets only the `choices` that have a label.",
  });

const settingsShape = {
  label: trimmed("label", 100).optional().meta({ description: "Shown in place of the name." }),
  description: trimmed("description", 500).optional(),
  popup: z.boolean("popup must be true or false.").optional().meta({
    description:
      "False: left out of popups. The attribute is still in tiles, the API and exports (D-158).",
  }),
  format: FormatSchema.optional(),
  display: z
    .enum(["link", "image", "markdown"], "display must be link, image or markdown.")
    .optional()
    .meta({
      description:
        "`link` and `image`: text that holds an address (D-159), or text and whole numbers with a `template`. `markdown`: text, whose HTML is shown as text (D-189).",
    }),
  template: text("template", TEMPLATE_LIMITS.length).optional().meta({
    description:
      "With `display` link or image: the address, with `{value}` after the host where the field's value goes, such as `https://photos.example.com/{value}.jpg` (D-188). At most 5 times; https only for an image. Whoever sees the layer sees it, so it must not hold a secret.",
  }),
  rules: RulesSchema.optional(),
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

const typeOf = (layer: Pick<Layer, "attributes">, name: string) =>
  layer.attributes.find((a) => a.name === name)?.type ?? "";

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

/** The most a layer's settings may take as JSON: whoever opens the layer loads them. */
export const MAX_FIELDS_BYTES = 256 * 1024;

export const fieldsTooLarge = (fields: readonly LayerField[]): boolean =>
  Buffer.byteLength(JSON.stringify(fields)) > MAX_FIELDS_BYTES;

export interface FieldsProblem {
  message: string;
  attribute?: string;
}

const NOT_VECTOR = "Only vector layers from a table or an upload have field settings.";

/** Why a list of field settings is refused; undefined when it is fine. */
export function fieldsProblem(
  layer: FieldsLayer & Pick<Layer, "kind" | "sourceType" | "featureIdColumn" | "primaryKey">,
  fields: readonly LayerField[],
): FieldsProblem | undefined {
  // Clearing is always fine.
  if (fields.length === 0) return undefined;
  if (!isCacheable(layer)) return { message: NOT_VECTOR };
  const kinds = settable(layer);
  const seen = new Set<string>();
  for (const { name, format, display, template, rules } of fields) {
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
    const shown = displayProblem(typeOf(layer, name), { display, template });
    if (shown) return { message: `“${name}”: ${shown}`, attribute: name };
    if (rules && Object.keys(rules).length > 0) {
      if (layer.sourceType !== "upload") {
        return refuse("cannot have rules: only an uploaded layer's features can be edited.");
      }
      if (name === featureIdOf(layer)) {
        return refuse("cannot have rules: it is the feature id, which is never edited.");
      }
      const problem = rulesProblem(typeOf(layer, name), rules);
      if (problem) return { message: `“${name}”: ${problem}`, attribute: name };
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
 * left out, and so are formats and displays that no longer fit its type. For
 * everyone who sees the layer, so of the rules only the choices' labels (D-180).
 */
export function fieldViews(layer: FieldsLayer & Pick<Layer, "fields">): FieldView[] {
  const kinds = settable(layer);
  return layer.fields.flatMap(
    ({ name, format, display, template, rules, ...rest }): FieldView[] => {
      const kind = kinds.get(name);
      if (!kind) return [];
      const fits = Object.entries(format ?? {}).filter(([key]) =>
        formatApplies(key as keyof FieldFormat, kind),
      );
      const labels = labelledChoices(fittingRules(typeOf(layer, name), rules));
      return [
        {
          name,
          kind,
          ...rest,
          ...(fits.length > 0 ? { format: Object.fromEntries(fits) as FieldFormat } : {}),
          ...fittingDisplay(typeOf(layer, name), { display, template }),
          ...(labels ? { rules: labels } : {}),
        },
      ];
    },
  );
}

/** The stored settings for a caller who only reads the layer: of the rules, the choices' labels. */
export function readersFields(fields: readonly LayerField[]): LayerField[] {
  return fields.map(({ rules, ...rest }) => {
    const labels = labelledChoices(rules);
    return labels ? { ...rest, rules: labels } : rest;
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
