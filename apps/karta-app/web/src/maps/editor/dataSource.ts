/** The layers whose rows a number, a chart or a filter can use, for the editor (D-211). */
import {
  type ChartBlock,
  type DataBlock,
  dataBlockProblem,
  FIELD_KINDS,
  hasParts,
} from "@karta/job-types/map-data";
import { type AttributeKind, attributeKind } from "@karta/job-types/row-rule";
import { fieldLabel } from "../../fields/layerFields.ts";
import { canFilter, filterAttributes, tileKey } from "../layerFilter.ts";
import type { LayerInfo } from "../MapLayersPanel.tsx";

export interface DataSource {
  id: string;
  title: string;
  fields: { name: string; type: string; label: string; key: boolean }[];
}

/** Null for a raster, a remote layer, or one that the author can't read. */
export const dataSource = (info: LayerInfo | undefined): DataSource | null =>
  canFilter(info)
    ? {
        id: info.id,
        title: info.title,
        fields: filterAttributes(info).map(({ name, type }) => ({
          name,
          type,
          label: fieldLabel({ fields: info.fields ?? [] }, name),
          key: name === tileKey(info),
        })),
      }
    : null;

export const suiting = (source: DataSource | undefined, kinds: readonly AttributeKind[]) =>
  (source?.fields ?? []).filter((f) => kinds.includes(attributeKind(f.type)));

/** Mostly another value on every row, which makes a poor chart. */
const NAMING = /(^|_)(name|nm|title|id|fid|code|address|photo|image|url|link|notes?|description)$/i;

/**
 * The first that suits, in the order of the kinds; a name or an identifier only when
 * nothing else of its kind does, and the key last of all.
 */
export function firstField(
  source: DataSource | undefined,
  kinds: readonly AttributeKind[],
): string | undefined {
  const fields = suiting(source, kinds);
  const rank = (f: DataSource["fields"][number]) =>
    (f.key ? 100 : 0) + (NAMING.test(f.name) ? 0.5 : 0) + kinds.indexOf(attributeKind(f.type));
  return fields.toSorted((a, b) => rank(a) - rank(b))[0]?.name;
}

/** The kinds of field that a form of chart is about. */
export const chartKinds = (form: ChartBlock["form"]): readonly AttributeKind[] =>
  form === "histogram" || form === "line" ? FIELD_KINDS[form] : FIELD_KINDS.parts;

/**
 * The block with fields that suit it, after its layer or its form changed: what still
 * fits stays. Null when the layer has no field for it.
 */
export function refit<T extends DataBlock>(block: T, source: DataSource | undefined): T | null {
  if (!source) return null;
  const fits = (candidate: DataBlock) => dataBlockProblem(candidate, source.fields) === undefined;
  const next: DataBlock = { ...block, layer: source.id };
  if (next.type !== "filter" && next.measure) {
    const alone = { ...next, type: "number" as const };
    const numeric = suiting(source, ["number"]).some((f) => f.name === next.measure?.field);
    if (!fits(alone as DataBlock) || (next.type === "chart" && !numeric)) delete next.measure;
  }
  if (next.type === "chart") {
    const { of = "count" } = next.measure ?? {};
    const sums = hasParts(next) && next.form !== "bars";
    if (next.form === "histogram" || (sums && of !== "sum")) delete next.measure;
    if (next.form !== "line" || !suiting(source, FIELD_KINDS.by).some((f) => f.name === next.by)) {
      delete next.by;
    }
  }
  if (next.type === "filter") {
    // A list of the other layers' fields only makes sense for the same kind of filter.
    if (next.also?.some((o) => o.layer === source.id)) {
      next.also = next.also.filter((o) => o.layer !== source.id);
    }
  }
  if (next.type !== "number" && !fits({ ...next, measure: undefined } as DataBlock)) {
    const kinds = next.type === "chart" ? chartKinds(next.form) : FIELD_KINDS[next.form];
    const field = firstField(source, kinds);
    if (field === undefined) return null;
    next.field = field;
  }
  return next as T;
}
