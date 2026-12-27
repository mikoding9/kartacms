/**
 * What a new label starts with (D-231), from the layer it is for: the field and
 * the font. Apart from labels.ts, which the model needs and which knows no layer.
 */
import type { Layer } from "../api/types.ts";
import { fieldViews } from "../fields/layerFields.ts";
import {
  BUNDLED_FONTS,
  type Drawing,
  defaultLabel,
  type GeometryFamily,
  type LabelSettings,
} from "./model.ts";

const INTEGER = /^(smallint|integer|bigint|int2|int4|int8|int)$/i;

/**
 * The fields a label can show: those the tiles carry. An uploaded layer's own
 * `karta_fid`, as any integer primary key, is a tile's feature id and not one of
 * its properties, so a label of it draws nothing.
 */
export const labelAttributes = (layer: Layer) =>
  layer.attributes.filter(
    ({ name, type }) =>
      name !== layer.geometryColumn &&
      name !== "karta_fid" &&
      !(name === layer.primaryKey && INTEGER.test(type.trim())),
  );

const NAME_LIKE = /^(name|title|label)$/i;
const NAME_IN = /(^|[_\s-])(name|title|label)([_\s-]|$)/i;

/**
 * The field a new label starts on: the popup's title, a text that is called a
 * name, any text that is no address or article, any field at all.
 */
export function firstLabelAttribute(layer: Layer): string {
  const usable = new Set(labelAttributes(layer).map((attribute) => attribute.name));
  const fields = fieldViews(layer).filter((field) => usable.has(field.name));
  const texts = fields.filter((field) => field.kind === "text");
  const plain = texts.filter((field) => !field.display && !field.template);
  const found =
    fields.find((field) => field.name === layer.popupTitle) ??
    plain.find((field) => NAME_LIKE.test(field.name)) ??
    plain.find((field) => NAME_IN.test(field.name)) ??
    plain[0] ??
    texts[0] ??
    fields[0];
  return found?.name ?? "";
}

/** The label that "Show labels" starts with. Its font is always the same, whatever has loaded. */
export function newLabel(layer: Layer, family: GeometryFamily, drawing: Drawing): LabelSettings {
  const label = defaultLabel(firstLabelAttribute(layer), BUNDLED_FONTS);
  if (family !== "point") return label;
  // Another drawing's circle is probably there, which this drawing knows nothing of.
  return { ...label, place: "below", distance: drawing.mark === "none" ? 10 : 4 };
}
