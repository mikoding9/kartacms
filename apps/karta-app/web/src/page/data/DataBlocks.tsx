/**
 * Numbers, charts and filters on a map's page (D-211 to D-214). Loaded only for a
 * page that has one. A chart whose parts are values is a list of buttons, which a
 * keyboard and a screen reader use as they are; the others have a table beside them.
 */
import {
  type BlockData,
  type ChartBlock,
  type DataBlock,
  type DataPart,
  type DataValue,
  hasParts,
  type NumberBlock,
} from "@karta/job-types/map-data";
import { type ComponentProps, type ReactNode, useMemo, useRef } from "react";
import type { FieldView } from "../../fields/format.ts";
import { ALIGN, FOCUS, Section, SIZES } from "../blocks.tsx";
import { usePage } from "../context.ts";
import { FilterView } from "./FilterView.tsx";
import { ACCENT, Histogram, Lines } from "./Plots.tsx";
import { type Rows, useRows } from "./rows.ts";
import { useTellShown } from "./shown.ts";
import {
  legendColours,
  ownColours,
  partColours,
  REST_COLOUR,
  shareText,
  totalText,
  valueText,
} from "./values.ts";

export default function DataBlockView({ block }: { block: DataBlock }) {
  return (
    <Section key={String(block.folded)} heading={block.heading} folded={block.folded}>
      {block.type === "number" ? (
        <NumberView block={block} />
      ) : block.type === "chart" ? (
        <ChartView block={block} />
      ) : (
        <FilterView block={block} />
      )}
    </Section>
  );
}

function useField(layerId: string, name: string | undefined): FieldView | undefined {
  const { layers } = usePage();
  return layers.find((l) => l.layerId === layerId)?.fields.find((f) => f.name === name);
}

/** The answer, or why there is none. What is there stays while a new one is on its way. */
export function Answer({
  rows: { data, problem, waiting },
  height,
  children,
}: {
  rows: Rows;
  /** Kept free until the first answer. */
  height: number;
  children: (data: BlockData) => ReactNode;
}) {
  return (
    <div aria-busy={waiting} className={waiting && data ? "opacity-60 transition-opacity" : ""}>
      {problem ? (
        <p role="status" className="text-xs text-neutral-600">
          {problem}
        </p>
      ) : data ? (
        children(data)
      ) : (
        <div style={{ height }} className="rounded-md bg-neutral-100" />
      )}
    </div>
  );
}

function NumberView({ block }: { block: NumberBlock }) {
  const rows = useRows(block);
  const field = useField(block.layer, block.measure?.field);
  const { size = "xl", align = "start", text = "{value}" } = block;
  return (
    <Answer rows={rows} height={36}>
      {(data) => {
        if (data.kind !== "number") return null;
        const number = totalText(data.value, block.measure, field, block.decimals);
        // The number stands out from the words around it.
        const [before = "", ...after] = text.split("{value}");
        const words = (part: string) => part && <span className="text-sm font-normal">{part}</span>;
        return (
          <p className={`font-semibold [overflow-wrap:anywhere] ${SIZES[size]} ${ALIGN[align]}`}>
            {words(before)}
            {after.length > 0 && <span className="karta-value">{number}</span>}
            {words(after.join(number))}
            <Newer data={data} />
          </p>
        );
      }}
    </Answer>
  );
}

/** The colour of each value: the map's where its legend has them. */
function useColours(layerId: string, parts: readonly { value: DataValue }[]): string[] {
  const legend = usePage().legends.get(layerId);
  const fromLegend = useMemo(() => legendColours(legend), [legend]);
  const seen = useRef(new Map<DataValue, number>());
  return partColours(parts, fromLegend, seen.current);
}

function ChartView({ block }: { block: ChartBlock }) {
  const rows = useRows(block);
  const measured = useField(block.layer, block.measure?.field);
  const value = (y: number | null) => totalText(y, block.measure, measured, block.decimals);
  const field = useField(block.layer, block.field);
  const by = useField(block.layer, block.by);
  return (
    <Answer rows={rows} height={140}>
      {(data) => (
        <figure className="m-0">
          {data.kind === "parts" && <Parts block={block} data={data} value={value} />}
          {data.kind === "histogram" && (
            <Histogram data={data} field={field} colour={block.color} />
          )}
          {data.kind === "line" && (
            <LineChart
              block={block}
              data={data}
              value={value}
              name={(line) =>
                line.rest ? "Other" : block.by ? valueText(line.value, by) : "Total"
              }
              adds={block.measure === undefined || ["count", "sum"].includes(block.measure.of)}
            />
          )}
          <figcaption className="mt-1.5 text-xs text-neutral-600">
            {data.rows === 0
              ? "Nothing here."
              : `${data.rows.toLocaleString()} ${data.rows === 1 ? "row" : "rows"}${block.rows === "all" ? "" : " in view"}`}
            <Newer data={data} />
          </figcaption>
        </figure>
      )}
    </Answer>
  );
}

function Newer({ data }: { data: BlockData }) {
  return data.published ? (
    <span
      className="ml-1 cursor-help text-xs font-normal text-neutral-500 underline decoration-dotted"
      title="Worked out from the layer's table, which can be newer than what the map draws."
    >
      from the table
    </span>
  ) : null;
}

function LineChart({
  block,
  ...props
}: Omit<ComponentProps<typeof Lines>, "colours" | "alone"> & { block: ChartBlock }) {
  const values = props.data.lines.filter(isValue);
  const colours = useColours(block.layer, values);
  const own = ownColours(block);
  const [first] = values;
  const alone = block.by === undefined ? block.color : first && own(first.value);
  const drawn = values.map(({ value }, at) => own(value) ?? colours[at] ?? REST_COLOUR);
  useTellShown(
    block.id,
    values.map(({ value }, at) => ({
      value,
      colour: (props.data.lines.length === 1 ? (alone ?? ACCENT) : drawn[at]) ?? REST_COLOUR,
    })),
  );
  return <Lines {...props} colours={drawn} alone={alone} />;
}

/** The line of the rest is always last, and has a colour of its own. */
const isValue = (line: { rest?: unknown }) => !line.rest;

type PartsData = Extract<BlockData, { kind: "parts" }>;

function Parts({
  block,
  data,
  value,
}: {
  block: ChartBlock;
  data: PartsData;
  value: (y: number | null) => string;
}) {
  const { rows } = usePage();
  const field = useField(block.layer, block.field);
  const parts = useMemo(
    () => (block.sort === "value" ? [...data.parts].sort(byValue) : data.parts),
    [data.parts, block.sort],
  );
  const bars = block.form === "bars";
  const colours = useColours(block.layer, parts);
  // Bars of one chart have one colour, unless the map gives each its own.
  const plain = bars && colours.every((c) => c.startsWith("var("));
  const own = ownColours(block);
  const colourOf = (value: DataValue, at: number) =>
    own(value) ??
    (bars ? block.color : undefined) ??
    (plain ? ACCENT : (colours[at] ?? REST_COLOUR));

  useTellShown(
    block.id,
    parts.map((part, at) => ({ value: part.value, colour: colourOf(part.value, at) })),
  );

  const choice = rows.choices[block.id];
  const chosen = choice && "in" in choice ? choice.in : [];
  const choose = (part: DataPart) => {
    const on = chosen.includes(part.value);
    const next = on ? chosen.filter((v) => v !== part.value) : [...chosen, part.value];
    rows.onChoose(block.id, next.length > 0 ? { in: next } : null);
  };
  const items: Item[] = parts.map((part, at) => ({
    key: `${typeof part.value}:${part.value}`,
    label: valueText(part.value, field),
    y: part.y,
    colour: colourOf(part.value, at),
    faded: chosen.length > 0 && !chosen.includes(part.value),
    chosen: chosen.includes(part.value),
    onChoose: block.clicks === false || part.inexact ? undefined : () => choose(part),
  }));
  if (data.rest && data.rest.y !== null) {
    items.push({
      key: "rest",
      label: `${data.rest.values.toLocaleString()} ${data.rest.values === 1 ? "other" : "others"}`,
      y: data.rest.y,
      colour: REST_COLOUR,
      faded: chosen.length > 0,
      chosen: false,
      onChoose: undefined,
    });
  }
  if (items.length === 0) return null;
  return hasParts(block) && !bars ? (
    <Shares form={block.form as "pie" | "ring" | "stack"} items={items} value={value} />
  ) : (
    <Bars items={items} value={value} />
  );
}

/** Numbers by size, texts by the alphabet; no value last. */
function byValue({ value: a }: DataPart, { value: b }: DataPart): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  return typeof a === "number" && typeof b === "number"
    ? a - b
    : String(a).localeCompare(String(b), undefined, { numeric: true });
}

interface Item {
  key: string;
  label: string;
  y: number | null;
  colour: string;
  faded: boolean;
  chosen: boolean;
  onChoose: (() => void) | undefined;
}

/** A row that filters the map, or one that only says something. */
function Row({ item, children }: { item: Item; children: ReactNode }) {
  const look = `block w-full rounded-sm px-1 py-0.5 text-left text-sm ${item.faded ? "opacity-45" : ""}`;
  return (
    <li>
      {item.onChoose ? (
        <button
          type="button"
          aria-pressed={item.chosen}
          title={item.chosen ? "Show the others again" : `Show only ${item.label}`}
          onClick={item.onChoose}
          className={`${look} cursor-pointer hover:bg-neutral-100 hover:opacity-100 ${FOCUS}`}
        >
          {children}
        </button>
      ) : (
        <div className={look}>{children}</div>
      )}
    </li>
  );
}

function Bars({ items, value }: { items: Item[]; value: (y: number | null) => string }) {
  // Many small ones together would dwarf the rest: they are only told.
  const numbers = items.map((item) => (item.key === "rest" ? 0 : (item.y ?? 0)));
  const low = Math.min(0, ...numbers);
  const span = Math.max(0, ...numbers) - low || 1;
  const zero = (-low / span) * 100;
  return (
    <ul className="karta-parts -mx-1" data-form="bars">
      {items.map((item) => {
        const width = (Math.abs(item.y ?? 0) / span) * 100;
        const below = (item.y ?? 0) < 0;
        return (
          <Row key={item.key} item={item}>
            <span className="flex items-baseline justify-between gap-3">
              <span className="min-w-0 truncate" title={item.label}>
                {item.label}
              </span>
              <span className="shrink-0 text-neutral-700 tabular-nums">{value(item.y)}</span>
            </span>
            {item.key !== "rest" && (
              <span aria-hidden className="mt-0.5 block h-2">
                <span
                  className={`karta-bar block h-full min-w-0.5 ${below ? "rounded-l-[4px]" : "rounded-r-[4px]"}`}
                  style={{
                    width: `${width}%`,
                    marginLeft: `${below ? zero - width : zero}%`,
                    background: item.colour,
                  }}
                />
              </span>
            )}
          </Row>
        );
      })}
    </ul>
  );
}

/** As on the map's legend: a pale colour is still seen on the page. */
const THIN_OUTLINE = "outline outline-1 -outline-offset-1 outline-neutral-500/40";

const TURN = 2 * Math.PI;

/** A slice of a ring from `from` to `to`, in parts of a turn, clockwise from the top. */
export function slice(from: number, to: number, outer: number, inner: number): string {
  // A whole turn begins where it ends, which draws nothing.
  const end = Math.min(to, from + 0.99999);
  const at = (turn: number, r: number) =>
    `${(r * Math.sin(turn * TURN)).toFixed(3)} ${(-r * Math.cos(turn * TURN)).toFixed(3)}`;
  const large = end - from > 0.5 ? 1 : 0;
  const back =
    inner > 0 ? `L ${at(end, inner)} A ${inner} ${inner} 0 ${large} 0 ${at(from, inner)}` : "L 0 0";
  return `M ${at(from, outer)} A ${outer} ${outer} 0 ${large} 1 ${at(end, outer)} ${back} Z`;
}

/** Parts of a whole: a pie, a ring or a bar, with its list, which has every number. */
function Shares({
  form,
  items,
  value,
}: {
  form: "pie" | "ring" | "stack";
  items: Item[];
  value: (y: number | null) => string;
}) {
  // A part below zero has no share of a whole.
  const sizes = items.map((item) => Math.max(0, item.y ?? 0));
  const total = sizes.reduce((sum, size) => sum + size, 0);
  const shares = sizes.map((size) => (total > 0 ? size / total : 0));
  let start = 0;
  const slices = items.map((item, at) => {
    const from = start;
    start += shares[at] ?? 0;
    return { item, from, to: start };
  });
  return (
    <div
      className={`karta-parts ${form === "stack" ? "" : "flex flex-wrap items-center gap-x-4 gap-y-2"}`}
      data-form={form}
    >
      {form === "stack" ? (
        <div aria-hidden className="mb-2 flex h-7 gap-0.5">
          {slices.map(({ item, from, to }) =>
            to > from ? (
              // biome-ignore lint/a11y/noStaticElementInteractions: The list below has the same as buttons.
              // biome-ignore lint/a11y/useKeyWithClickEvents: As above.
              <div
                key={item.key}
                title={`${item.label}: ${value(item.y)} (${shareText(to - from)})`}
                onClick={item.onChoose}
                className={`karta-slice min-w-0.5 basis-0 rounded-[4px] ${THIN_OUTLINE} ${item.faded ? "opacity-30" : ""} ${item.onChoose ? "cursor-pointer" : ""}`}
                style={{ flexGrow: to - from, background: item.colour }}
              />
            ) : null,
          )}
        </div>
      ) : (
        <svg viewBox="-51 -51 102 102" className="size-32 shrink-0" aria-hidden>
          <title>Shares</title>
          {slices.map(({ item, from, to }) =>
            to > from ? (
              // biome-ignore lint/a11y/noStaticElementInteractions: The list beside it has the same as buttons.
              <path
                key={item.key}
                d={slice(from, to, 50, form === "ring" ? 30 : 0)}
                onClick={item.onChoose}
                className={`karta-slice ${item.faded ? "opacity-30" : ""} ${item.onChoose ? "cursor-pointer" : ""}`}
                style={{
                  fill: item.colour,
                  // The gap between the slices, but no line across a whole.
                  stroke: to - from < 0.9999 ? "var(--color-surface)" : undefined,
                  strokeWidth: 1.5,
                }}
              >
                <title>{`${item.label}: ${value(item.y)} (${shareText(to - from)})`}</title>
              </path>
            ) : null,
          )}
          {/* The round edges; between the slices there is a gap. */}
          {total > 0 &&
            (form === "ring" ? [50, 30] : [50]).map((r) => (
              <circle
                key={r}
                r={r}
                fill="none"
                strokeWidth={0.8}
                className="pointer-events-none stroke-neutral-500/40"
              />
            ))}
        </svg>
      )}
      <ul className="-mx-1 min-w-28 flex-1">
        {items.map((item, at) => (
          <Row key={item.key} item={item}>
            <span className="flex items-baseline gap-2">
              <span
                aria-hidden
                className={`size-2.5 shrink-0 self-center rounded-[3px] ${THIN_OUTLINE}`}
                style={{ background: item.colour }}
              />
              <span className="min-w-0 flex-1 truncate" title={item.label}>
                {item.label}
              </span>
              <span className="shrink-0 text-neutral-700 tabular-nums" title={value(item.y)}>
                {shareText(shares[at] ?? 0)}
                <span className="sr-only">, {value(item.y)}</span>
              </span>
            </span>
          </Row>
        ))}
      </ul>
    </div>
  );
}
