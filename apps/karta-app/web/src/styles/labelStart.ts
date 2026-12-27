/**
 * What a new label starts with (D-231), from the layer it is for: the field and
 * the font. Apart from labels.ts, which the model needs and which knows no layer.
 */
import type { Layer } from "../api/types.ts";
import { fieldViews } from "../fields/layerFields.ts";
import { isFromMiddle, MAX_DISTANCE, MAX_DISTANCE_ALONG, plainEdge } from "./labels.ts";
import {
  BUNDLED_FONTS,
  type Drawing,
  defaultLabel,
  type GeometryFamily,
  type LabelSettings,
  sizeOf,
  usesIcon,
  zoomOf,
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

/** Between a new label and the circle, or the line. */
const GAP: Record<GeometryFamily, number> = { point: 4, geometry: 4, polygon: 4, line: 2 };

/**
 * The distance a label starts with. A drawing of labels only counts from the
 * point, where another drawing's circle probably is: its label starts just
 * outside the largest one, where that has one size.
 */
export function startDistance(
  drawings: readonly Drawing[],
  drawing: Drawing,
  mark: Drawing["mark"],
  family: GeometryFamily,
): number {
  if (mark !== "none" || family === "polygon") return GAP[family];
  const others = drawings.filter((other) => other.id !== drawing.id && other.mark === "shape");
  const plain = others.filter(
    (other) => !sizeOf(other) && !zoomOf(other) && !(family !== "line" && usesIcon(other)),
  );
  // One whose size varies, or none at all: a guess that suits a small one.
  const guess =
    plain.length < others.length || plain.length === 0 ? (family === "line" ? 6 : 10) : 0;
  const edges = plain.map((other) => plainEdge(other, family) + GAP[family]);
  return Math.min(
    family === "line" ? MAX_DISTANCE_ALONG : MAX_DISTANCE,
    Math.ceil(Math.max(guess, ...edges)),
  );
}

/** The label that "Show labels" starts with. Its font is always the same, whatever has loaded. */
export function newLabel(
  layer: Layer,
  family: GeometryFamily,
  drawing: Drawing,
  drawings: readonly Drawing[],
): LabelSettings {
  const label = defaultLabel(firstLabelAttribute(layer), BUNDLED_FONTS);
  if (family === "polygon") return label;
  return {
    ...label,
    place: family === "line" ? "line-above" : "below",
    distance: startDistance(drawings, drawing, drawing.mark, family),
  };
}

/**
 * The label once its drawing draws its shape, or labels only: a distance that
 * nobody has changed becomes the one such a drawing starts with.
 */
export function labelForMark(
  drawings: readonly Drawing[],
  drawing: Drawing,
  mark: Drawing["mark"],
  family: GeometryFamily,
): LabelSettings | null {
  const { label } = drawing;
  if (!label || mark === drawing.mark) return label;
  const next = startDistance(drawings, drawing, mark, family);
  // An earlier version's, which would now be on another drawing's circle.
  if (isFromMiddle(label, family) && mark === "none" && next > 1.2 * label.size)
    return { ...label, place: "below", distance: next };
  return label.distance === startDistance(drawings, drawing, drawing.mark, family)
    ? { ...label, distance: next }
    : label;
}
