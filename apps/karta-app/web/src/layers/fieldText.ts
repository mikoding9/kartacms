/**
 * How the admin panel names a layer's attributes and shows their values with the
 * field settings (D-158, D-159). A screen that only shows data uses the label. One
 * where the name ends up in a file, a rule or a style uses `fieldOption`, "Label
 * (column)", since that is where the column's own name matters.
 */
import type { Layer } from "../api/types.ts";
import { choiceLabel, type FieldKind, type FieldView, formatField } from "../fields/format.ts";
import { fieldLabel, fieldViews } from "../fields/layerFields.ts";
import { markdownLine } from "../fields/markdown.ts";
import { cut, formatCell, formatNumber, orderColumns, TEXT_LIMIT } from "./items.ts";

/** A plain word for what a field holds, in place of the column's type. */
export const KIND_TEXT: Record<FieldKind, string> = {
  text: "Text",
  number: "Number",
  boolean: "Yes or no",
  date: "Date",
  timestamp: "Date and time",
  timestamptz: "Date and time",
  uuid: "Unique id",
  other: "Other",
};

/** "Area (area_ha)", or the column's name when it has no label. */
export function fieldOption(layer: Pick<Layer, "fields">, name: string): string {
  const label = fieldLabel(layer, name);
  return label === name ? name : `${label} (${name})`;
}

/** The label, with the column when another attribute is shown under the same name. */
export function distinctLabel(layer: Pick<Layer, "attributes" | "fields">, name: string): string {
  const label = fieldLabel(layer, name);
  const shared = layer.attributes.some(
    (attribute) => attribute.name !== name && fieldLabel(layer, attribute.name) === label,
  );
  return shared ? fieldOption(layer, name) : label;
}

/** `fieldOption`, with the type after a column that has no label to explain it. */
export function fieldOptionWithType(
  layer: Pick<Layer, "fields">,
  attribute: { name: string; type: string },
): string {
  const option = fieldOption(layer, attribute.name);
  return option === attribute.name ? `${attribute.name} (${attribute.type})` : option;
}

/** The attributes in display order without the geometry, the feature id first. */
export function displayAttributes(
  layer: Pick<Layer, "attributes" | "fields" | "geometryColumn">,
  featureId: string | null,
) {
  const byName = new Map(layer.attributes.map((attribute) => [attribute.name, attribute]));
  const ordered = fieldViews(layer).flatMap((field) => byName.get(field.name) ?? []);
  return orderColumns(ordered, featureId);
}

export interface ShownValue {
  /** One line, cut when long: for a table cell. */
  text: string;
  /** Not cut: for the feature panel. */
  whole: string;
  /** The value as stored, when `text` differs from it: for a tooltip. */
  stored?: string | undefined;
  isNull: boolean;
  href?: string | undefined;
  image?: string | undefined;
  /** `whole` is Markdown, to be drawn (D-189); `text` is its first line, without marks. */
  markdown?: true | undefined;
}

/** A value as the Data tab shows it: as before, unless its field has a format, a display or a label for it. */
export function showValue(value: unknown, field: FieldView | undefined): ShownValue {
  if (value !== null && value !== undefined && typeof value !== "object" && field?.rules) {
    const stored = String(value);
    if (choiceLabel(stored, value, field) !== undefined) {
      const { text, href, image } = formatField(value, field);
      return { text: cut(text, TEXT_LIMIT).text, whole: text, stored, isNull: false, href, image };
    }
  }
  if (value === null || value === undefined || !(field?.format || field?.display)) {
    const cell = formatCell(value);
    return {
      text: cell.text,
      whole: cell.full ?? cell.text,
      stored: cell.full,
      isNull: cell.isNull === true,
    };
  }
  const formatted = formatField(value, field);
  if (formatted.markdown) {
    const line = cut(markdownLine(formatted.text), TEXT_LIMIT);
    return {
      text: line.text,
      whole: formatted.text,
      stored: line.full,
      isNull: false,
      markdown: true,
    };
  }
  // Without its own decimals a number is rounded as in any other cell.
  const rounded =
    typeof value === "number" && field.kind === "number" && field.format?.decimals === undefined
      ? formatNumber(value)
      : undefined;
  const line = rounded?.full ? formatField(rounded.text, field).text : formatted.text;
  const short = cut(line, TEXT_LIMIT);
  return {
    text: short.text,
    whole: formatted.text,
    stored: formatted.full ?? rounded?.full ?? short.full,
    isNull: false,
    href: formatted.href ?? formatted.image,
    image: formatted.image,
  };
}
