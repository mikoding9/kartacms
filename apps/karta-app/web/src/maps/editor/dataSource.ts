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
import { canFilter, filterAttributes } from "../layerFilter.ts";
import type { LayerInfo } from "../MapLayersPanel.tsx";

export interface DataSource {
  id: string;
  title: string;
  fields: {
    name: string;
    type: string;
    label: string;
    key: boolean;
    /** Somebody gave it a label, or kept it in the popups where others were taken out. */
    chosen?: boolean;
  }[];
}

/** Null for a raster, a remote layer, or one that the author can't read. */
export function dataSource(info: LayerInfo | undefined): DataSource | null {
  if (!canFilter(info)) return null;
  const settings = new Map((info.fields ?? []).map((field) => [field.name, field]));
  const isHidden = (name: string) => settings.get(name)?.popup === false;
  const someHidden = [...settings.keys()].some(isHidden);
  return {
    id: info.id,
    title: info.title,
    fields: filterAttributes(info).map(({ name, type }) => ({
      name,
      type,
      label: fieldLabel({ fields: info.fields ?? [] }, name),
      key: name === info.primaryKey,
      chosen: Boolean(settings.get(name)?.label) || (someHidden && !isHidden(name)),
    })),
  };
}

export const suiting = (source: DataSource | undefined, kinds: readonly AttributeKind[]) =>
  (source?.fields ?? []).filter((f) => kinds.includes(attributeKind(f.type)));

type Field = DataSource["fields"][number];

/** `magType` and `Land-Use` as `mag_type` and `land_use`, for the words below. */
const words = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .toLowerCase();
const ends = (list: string) => new RegExp(`(^|_)(${list})$`);

/** Few values, each on many rows: what a chart's parts and a filter's list are for. */
const GROUPING = ends(
  "type|kind|class|category|cat|status|state|level|grade|rank|tier|group|alert|severity|priority|" +
    "zone|region|country|province|county|district|city|sector|use|usage|landuse|landcover|" +
    "material|surface|species|genus|family|owner|ownership|operator|agency|source|network|net|" +
    "gender|sex|access|condition|phase|stage|season|brand|theme|topic|tag",
);
/** Mostly another value on every row, which makes a poor chart: better than nothing. */
const NAMING = ends("name|nm|title|label|code|ref");
/** Another value on every row, and long: text to read, addresses, identifiers. */
const UNIQUE = ends(
  "id|ids|fid|gid|oid|uid|uuid|guid|key|address|addr|place|location|photo|image|img|picture|" +
    "url|uri|link|href|website|web|email|mail|phone|tel|fax|notes?|description|desc|details?|" +
    "comments?|remarks?|text|summary|geom|geometry|wkt|json|" +
    "time|date|datetime|timestamp|updated|created|modified",
);
/** Numbers that say where or when, or which row: nothing to add up or to spread out. */
const NOT_AMOUNT = ends(
  "id|ids|fid|gid|oid|uid|key|code|ref|lat|latitude|lon|lng|long|longitude|x|y|z|" +
    "time|date|datetime|timestamp|updated|created|modified|tz|year|zip|postcode|phone",
);
const WHOLE = /int|serial/i;

/** From 0, the best, up: how poorly a field suits a part for each value. */
function asGroups(field: Field): number {
  const name = words(field.name);
  const kind = attributeKind(field.type);
  if (kind === "uuid" || UNIQUE.test(name)) return 6;
  if (GROUPING.test(name)) return 0;
  if (kind === "boolean") return 1;
  if (NAMING.test(name)) return 4;
  if (kind === "text") return 2;
  // A whole number may be a class; a measured one is another on every row.
  return WHOLE.test(field.type) && !NOT_AMOUNT.test(name) ? 3 : 5;
}

/**
 * The one that suits best. Where a text may do (a chart's parts, a filter's values), a
 * field with few values by its name and type, as the editor doesn't know the values
 * themselves; else the first in the order of the kinds that isn't a place, a time or an
 * identifier. Among those that suit, one that somebody labelled or kept in the popups
 * comes first. What differs on every row only when nothing else does, and the key last
 * of all.
 */
export function firstField(
  source: DataSource | undefined,
  kinds: readonly AttributeKind[],
): string | undefined {
  const fields = suiting(source, kinds);
  const groups = kinds.includes("text");
  const rank = (f: Field) => {
    const kind = attributeKind(f.type);
    const last = f.key ? 100 : 0;
    if (groups) {
      const group = asGroups(f);
      // 0 to 3 suit; 4 and more are names, measured numbers and identifiers.
      return last + (f.chosen || group > 3 ? group : 3.1 + group / 10);
    }
    const poor = kind === "number" && NOT_AMOUNT.test(words(f.name));
    return last + kinds.indexOf(kind) + (poor ? 0.5 : 0) + (f.chosen ? 0 : 0.25);
  };
  return fields.toSorted((a, b) => rank(a) - rank(b))[0]?.name;
}

/**
 * A number for a ready-made page to show instead of `field`: when somebody chose fields of
 * the layer, but not this one, which may be a code. Undefined when there is none.
 */
export function chosenNumber(source: DataSource | undefined, field: string): string | undefined {
  if (source?.fields.find((f) => f.name === field)?.chosen) return undefined;
  const name = firstField(source, ["number"]);
  const found = source?.fields.find((f) => f.name === name);
  return found?.chosen && !found.key && !NOT_AMOUNT.test(words(found.name)) ? name : undefined;
}

/** What a ready-made page calls a chart: its field, as visitors read it. */
export const fieldHeading = (source: DataSource | undefined, field: string) =>
  (source?.fields.find((f) => f.name === field)?.label ?? field).slice(0, 200);

/**
 * The chart with its heading after its new field, while the heading is still the name of
 * the field it had; one that the author wrote stays, and a chart without one gets none.
 */
export function renamed<T extends DataBlock>(
  before: DataBlock,
  from: DataSource | undefined,
  next: T,
  to: DataSource | undefined,
): T {
  if (before.type !== "chart" || next.type !== "chart" || !before.heading) return next;
  if (before.field === next.field && from?.id === to?.id) return next;
  const own =
    before.heading !== fieldHeading(from, before.field) && before.heading !== before.field;
  return own ? next : { ...next, heading: fieldHeading(to, next.field) };
}

/** The field whose values have a colour each in the chart; undefined for a chart of one colour. */
export const colouredField = (block: ChartBlock): string | undefined =>
  hasParts(block) ? block.field : block.form === "line" ? block.by : undefined;

/** Whether one colour can be chosen for all of the chart: bars, a histogram, a line alone. */
export const hasOneColour = (block: ChartBlock): boolean =>
  block.form === "bars" || colouredField(block) === undefined;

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
  if (next.type === "chart" && block.type === "chart") {
    // The colours are of one field's values. (`block` may have its new form already.)
    const field = colouredField(next);
    const same = next.layer === block.layer && field === colouredField(block);
    if (!same || field === undefined) delete next.colors;
    // One colour for all of them: only where the settings still offer it.
    if (!hasOneColour(next)) delete next.color;
  }
  return next as T;
}
