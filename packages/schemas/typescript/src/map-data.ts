/**
 * Numbers, charts and filters on a map's page (D-211 to D-213): what the server,
 * the visitor's page and the editor agree on. A visitor's choice becomes a row
 * rule here, once; the server compiles that to SQL and the page to a MapLibre
 * expression (map-filter.ts), so the map and the totals show the same rows.
 *
 * Licensed MIT, like the rest of this package.
 */
import type { BlockOf, MapDesign, MapScene, PageBlock } from "./map-design.ts";
import { type AttributeKind, attributeKind, type RowRule, type RuleAttribute } from "./row-rule.ts";

export type NumberBlock = BlockOf<"number">;
export type ChartBlock = BlockOf<"chart">;
export type FilterBlock = BlockOf<"filter">;
/** A block that is worked out from a layer's rows. */
export type DataBlock = NumberBlock | ChartBlock | FilterBlock;
export type Measure = NonNullable<NumberBlock["measure"]>;
export type LineStep = NonNullable<ChartBlock["every"]>;

export const isDataBlock = (block: PageBlock): block is DataBlock =>
  block.type === "number" || block.type === "chart" || block.type === "filter";

export const dataBlocks = (design: MapDesign | null | undefined): DataBlock[] =>
  (design?.panels ?? []).flatMap((panel) =>
    panel.blocks.flatMap((block) => (isDataBlock(block) ? [block] : [])),
  );

/** Charts with a part for each value of a field. */
export const hasParts = (block: ChartBlock): boolean =>
  block.form !== "histogram" && block.form !== "line";

/** How many values get a part. */
export const partsLimit = ({ form, limit }: ChartBlock): number =>
  form === "bars" ? (limit ?? 10) : Math.min(limit ?? 6, 6);

/** Values that a filter's list offers. */
export const FILTER_VALUES = 50;
/** Lines of a line chart, without the one for the rest. */
export const CHART_LINES = 5;
/** Values of a chart with a colour of their own (D-233), at most. */
export const CHART_COLORS = 50;
/** Values chosen in one filter, at most: as many as a rule may have. */
export const MAX_CHOSEN = 200;

const VALUES: readonly AttributeKind[] = ["text", "number", "boolean", "uuid"];
const DATES: readonly AttributeKind[] = ["date", "timestamp", "timestamptz"];

/** What kinds of field suit each use; the editor offers only those. */
export const FIELD_KINDS = {
  parts: VALUES,
  histogram: ["number"],
  line: DATES,
  by: VALUES,
  values: VALUES,
  range: ["number"],
  dates: DATES,
  switch: ["boolean"],
  sum: ["number"],
  avg: ["number"],
  /** The smallest and largest as a number block; in a chart they must be numbers. */
  min: ["number", ...DATES],
  max: ["number", ...DATES],
} as const satisfies Record<string, readonly AttributeKind[]>;

type Fields = readonly RuleAttribute[];

const kindOf = (name: string, fields: Fields): AttributeKind | undefined => {
  const found = fields.find((f) => f.name === name);
  return found && attributeKind(found.type);
};

/** Why the block can't be worked out with these fields, for people; undefined when it can. */
export function dataBlockProblem(block: DataBlock, fields: Fields): string | undefined {
  const check = (name: string | undefined, kinds: readonly AttributeKind[], what: string) => {
    if (name === undefined) return undefined;
    const kind = kindOf(name, fields);
    if (kind === undefined) return `The layer has no field “${name}” any more.`;
    return kinds.includes(kind) ? undefined : `“${name}” is not ${what}.`;
  };
  const number = "a field of numbers";
  const date = "a field of dates";
  const values = "a field with values to count";
  if (block.type === "filter") {
    const what = {
      values: "a field with values to choose from",
      range: number,
      dates: date,
      switch: "a yes or no field",
    }[block.form];
    return check(block.field, FIELD_KINDS[block.form], what);
  }
  const { of = "count", field } = block.measure ?? {};
  if (block.type === "number") {
    return of === "count" ? undefined : check(field, FIELD_KINDS[of], `${number} or dates`);
  }
  const own =
    block.form === "histogram"
      ? check(block.field, FIELD_KINDS.histogram, number)
      : block.form === "line"
        ? (check(block.field, FIELD_KINDS.line, date) ?? check(block.by, FIELD_KINDS.by, values))
        : check(block.field, FIELD_KINDS.parts, values);
  return own ?? (of === "count" ? undefined : check(field, ["number"], number));
}

/** The design without the data blocks of layers that `keep` refuses; the same when there are none. */
export function keepDataBlocks(design: MapDesign, keep: (layerId: string) => boolean): MapDesign {
  if (dataBlocks(design).every((b) => keep(b.layer) && others(b).every((o) => keep(o.layer)))) {
    return design;
  }
  return {
    ...design,
    panels: design.panels?.map((panel) => ({
      ...panel,
      blocks: panel.blocks.flatMap((block): PageBlock[] => {
        if (!isDataBlock(block)) return [block];
        if (!keep(block.layer)) return [];
        if (block.type !== "filter" || !block.also) return [block];
        return [{ ...block, also: block.also.filter((o) => keep(o.layer)) }];
      }),
    })),
  };
}

const others = (block: DataBlock) => (block.type === "filter" ? (block.also ?? []) : []);

// --- Layers that are closed to whoever asks (D-223) ----------------------------------

/** In place of a terrain's layer that the reader can't see. */
export const CLOSED = "closed";

type Keep = (layerId: string) => boolean;

/** Every layer the design names, wherever it does. */
export function layersNamed(design: MapDesign): Set<string> {
  const terrain = design.scene?.terrain?.layer;
  return new Set([
    ...(design.panels ?? []).flatMap((panel) =>
      panel.blocks.flatMap((block) =>
        isDataBlock(block)
          ? [block.layer, ...others(block).map((o) => o.layer)]
          : block.type === "layers" || block.type === "legend"
            ? (block.only ?? [])
            : [],
      ),
    ),
    ...(design.views ?? []).flatMap((view) => view.layers ?? []),
    ...(terrain === undefined ? [] : [terrain]),
  ]);
}

const mapBlocks = (design: MapDesign, change: (block: PageBlock) => PageBlock[]): MapDesign =>
  design.panels
    ? {
        ...design,
        panels: design.panels.map((panel) => ({ ...panel, blocks: panel.blocks.flatMap(change) })),
      }
    : design;

/** The design with only these layers in its lists of ids: of layer lists, legends and views. */
function keepListed(design: MapDesign, keep: Keep): MapDesign {
  const kept = mapBlocks(design, (block) =>
    (block.type === "layers" || block.type === "legend") && block.only
      ? [{ ...block, only: block.only.filter(keep) }]
      : [block],
  );
  if (!kept.views) return kept;
  return {
    ...kept,
    views: kept.views.map((view) =>
      view.layers ? { ...view, layers: view.layers.filter(keep) } : view,
    ),
  };
}

function withTerrain(design: MapDesign, terrain: MapScene["terrain"]): MapDesign {
  const { terrain: _, ...scene } = design.scene ?? {};
  return { ...design, scene: terrain ? { ...scene, terrain } : scene };
}

/** The design for someone who only looks: nothing tells of a layer that isn't `open` to them. */
export function designForReader(design: MapDesign, open: Keep): MapDesign {
  const kept = mapBlocks(keepListed(keepDataBlocks(design, open), open), (block) =>
    block.type === "closed" ? [] : [block],
  );
  const terrain = kept.scene?.terrain;
  return terrain && !open(terrain.layer) ? withTerrain(kept, undefined) : kept;
}

/**
 * The design for someone who may save it, from whom some layers are closed: a
 * marker stands where a block is about one of them, and `fillClosed` turns it back.
 * The lists of ids keep a closed layer that is `listed`: they are told that it is on
 * the map.
 */
export function designForEditor(design: MapDesign, open: Keep, listed: Keep): MapDesign {
  const marked = mapBlocks(
    keepListed(design, (id) => open(id) || listed(id)),
    (block) =>
      isDataBlock(block) && ![block, ...others(block)].every((about) => open(about.layer))
        ? [{ id: block.id, type: "closed" }]
        : [block],
  );
  const terrain = marked.scene?.terrain;
  return terrain && !open(terrain.layer) ? withTerrain(marked, { layer: CLOSED }) : marked;
}

/** A design that was sent, with what its markers stand for in the `stored` one. */
export function fillClosed(design: MapDesign, stored: MapDesign | null | undefined): MapDesign {
  const blocks = new Map(
    (stored?.panels ?? []).flatMap((panel) => panel.blocks.map((block) => [block.id, block])),
  );
  const filled = mapBlocks(design, (block) => {
    if (block.type !== "closed") return [block];
    const meant = blocks.get(block.id);
    return meant && meant.type !== "closed" ? [meant] : [];
  });
  return filled.scene?.terrain?.layer === CLOSED
    ? withTerrain(filled, stored?.scene?.terrain)
    : filled;
}

/** The fields of a layer that the design's data blocks name. */
export function blockFields(design: MapDesign | null | undefined, layerId: string): Set<string> {
  const names = dataBlocks(design).flatMap((block) => [
    ...(block.layer !== layerId
      ? []
      : block.type === "number"
        ? [block.measure?.field]
        : block.type === "chart"
          ? [block.field, block.measure?.field, block.by]
          : [block.field]),
    ...others(block).flatMap((o) => (o.layer === layerId ? [o.field] : [])),
  ]);
  return new Set(names.filter((name) => name !== undefined));
}

// --- What the server answers ---------------------------------------------------------

/** A field's value as a chart or a list shows it; null: the rows without one. */
export type DataValue = string | number | boolean | null;

export interface DataPart {
  value: DataValue;
  /** The measure; null where no row has a number. */
  y: number | null;
  /**
   * The value can't be chosen: it was shortened, or is a whole number that
   * JavaScript would round, and so stands here as text.
   */
  inexact?: true;
}

export type BlockData = {
  /** The rows it was worked out from. */
  rows: number;
  /** The map draws a published file; these rows are the table's, which can be newer. */
  published?: true;
} & (
  | { kind: "number"; value: number | string | null }
  /** `rest`: the values without a part of their own, taken together; null when it has no meaning. */
  | { kind: "parts"; parts: DataPart[]; rest: { values: number; y: number | null } | null }
  | { kind: "histogram"; from: number; step: number; counts: number[] }
  | {
      kind: "line";
      every: LineStep;
      /** Dates as YYYY-MM-DD, the first day of each step; steps without rows are left out. */
      lines: { value: DataValue; rest?: true; points: [string, number | null][] }[];
    }
  | { kind: "range"; min: number | null; max: number | null }
  | { kind: "dates"; min: string | null; max: string | null }
);

// --- What a visitor chooses ----------------------------------------------------------

/** A list of values, a range with an open end or none, or a switch that is on. */
export type Choice =
  | { in: DataValue[] }
  | { from?: number | string | undefined; to?: number | string | undefined }
  | { on: true };

/** By the id of the filter, or of the chart that was clicked. */
export type Choices = Record<string, Choice>;

/** What a block filters by, or nothing. */
export function filterTargets(
  block: PageBlock,
): { form: FilterBlock["form"]; layer: string; field: string }[] {
  if (block.type === "filter") {
    const { form } = block;
    return [block, ...(block.also ?? [])].map(({ layer, field }) => ({ form, layer, field }));
  }
  return block.type === "chart" && hasParts(block) && block.clicks !== false
    ? [{ form: "values", layer: block.layer, field: block.field }]
    : [];
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const dayAfter = (day: string): string => {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
};
const isDay = (value: unknown): value is string =>
  typeof value === "string" &&
  DAY.test(value) &&
  !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) &&
  value > "0001" &&
  value < "9999-12-31";
const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const allOf = (rules: RowRule[]): RowRule | undefined =>
  rules.length > 1 ? { all: rules as [RowRule, ...RowRule[]] } : rules[0];

/**
 * A choice as a rule on one field; undefined when it doesn't fit the field.
 * Dates are whole days, in UTC as the tiles have them, both ends included.
 */
export function choiceRule(
  form: FilterBlock["form"],
  choice: Choice,
  field: RuleAttribute,
): RowRule | undefined {
  const attr = field.name;
  const kind = attributeKind(field.type);
  if (!(FIELD_KINDS[form] as readonly AttributeKind[]).includes(kind)) return undefined;
  if (form === "switch") return "on" in choice ? { attr, op: "eq", value: true } : undefined;
  if (form === "values") {
    if (!("in" in choice) || choice.in.length === 0 || choice.in.length > MAX_CHOSEN) {
      return undefined;
    }
    const wanted = kind === "number" ? "number" : kind === "boolean" ? "boolean" : "string";
    const chosen = choice.in.filter((v) => v !== null);
    if (!chosen.every((v) => typeof v === wanted)) return undefined;
    const rules: RowRule[] = [];
    if (kind === "boolean") {
      rules.push(...chosen.map((value): RowRule => ({ attr, op: "eq", value: value as boolean })));
    } else if (chosen.length > 0) {
      rules.push({ attr, op: "in", values: chosen } as RowRule);
    }
    if (chosen.length < choice.in.length) rules.push({ attr, op: "is_null" });
    return rules.length > 1 ? { any: rules as [RowRule, ...RowRule[]] } : rules[0];
  }
  if ("in" in choice || "on" in choice) return undefined;
  const { from, to } = choice;
  const fits = form === "range" ? isNumber : isDay;
  if ((from !== undefined && !fits(from)) || (to !== undefined && !fits(to))) return undefined;
  const rules: RowRule[] = [];
  if (form === "range" || kind === "date") {
    if (from !== undefined) rules.push({ attr, op: "ge", value: from });
    if (to !== undefined) rules.push({ attr, op: "le", value: to });
  } else {
    const start = kind === "timestamptz" ? "T00:00:00Z" : "T00:00:00";
    if (from !== undefined) rules.push({ attr, op: "ge", value: `${from}${start}` });
    if (to !== undefined) rules.push({ attr, op: "lt", value: `${dayAfter(String(to))}${start}` });
  }
  return allOf(rules);
}

/**
 * The rules that the visitor's choices put on one layer. `except` is a block that
 * doesn't answer to its own choice: a chart still shows the bars beside the one
 * that was clicked. A choice that fits nothing is named in `unfit`.
 */
export function choiceRules(
  design: MapDesign | null | undefined,
  choices: Choices,
  layer: { id: string; attributes: Fields },
  except?: string,
): { rules: RowRule[]; unfit: string[] } {
  const rules: RowRule[] = [];
  const unfit: string[] = [];
  const blocks = new Map(dataBlocks(design).map((b) => [b.id, b]));
  for (const [id, choice] of Object.entries(choices)) {
    const block = blocks.get(id);
    const targets = block ? filterTargets(block) : [];
    if (targets.length === 0) unfit.push(id);
    if (id === except) continue;
    for (const { form, layer: target, field: name } of targets) {
      if (target !== layer.id) continue;
      const field = layer.attributes.find((a) => a.name === name);
      const rule = field && choiceRule(form, choice, field);
      if (rule) rules.push(rule);
      else unfit.push(id);
    }
  }
  return { rules, unfit };
}

const MAX_CHOICES = 50;

/** Choices from outside (an address, a request); undefined when they are none. */
export function readChoices(text: string | null | undefined): Choices | undefined {
  if (!text) return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length > MAX_CHOICES || !entries.every(([, choice]) => isChoice(choice))) {
    return undefined;
  }
  return Object.fromEntries(entries) as Choices;
}

function isChoice(value: unknown): value is Choice {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  const { in: list, on, from, to } = value as Record<string, unknown>;
  if (list !== undefined) {
    return (
      keys.length === 1 &&
      Array.isArray(list) &&
      list.length > 0 &&
      list.length <= MAX_CHOSEN &&
      list.every((v) => v === null || ["string", "number", "boolean"].includes(typeof v))
    );
  }
  if (on !== undefined) return keys.length === 1 && on === true;
  const end = (v: unknown) => v === undefined || typeof v === "string" || isNumber(v);
  return keys.length > 0 && keys.every((k) => k === "from" || k === "to") && end(from) && end(to);
}
