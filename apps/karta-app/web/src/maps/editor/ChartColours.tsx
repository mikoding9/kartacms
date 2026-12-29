/**
 * A chart's own colours (D-233): one for the whole chart where it has one, and
 * one for each value of its field. What isn't chosen stays as the map or Karta
 * gives it (page/data/values.ts).
 */
import {
  CHART_COLORS,
  CHART_LINES,
  type ChartBlock,
  type DataValue,
  hasParts,
  partsLimit,
} from "@karta/job-types/map-data";
import { type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { LuRotateCcw } from "react-icons/lu";
import { PageContext } from "../../page/context.ts";
import { useShown } from "../../page/data/shown.ts";
import {
  legendColours,
  ownColours,
  partColours,
  textOf,
  valueText,
} from "../../page/data/values.ts";
import {
  Button,
  Collapsible,
  ColorField,
  IconButton,
  Spinner,
  TextField,
} from "../../ui/index.tsx";
import { colouredField, type DataSource, hasOneColour } from "./dataSource.ts";

/** Values asked for: as many as a chart can show. */
const VALUES = 20;
/** Longer lists can be searched. */
const LONG_LIST = 12;
const HEX = /^#[0-9a-f]{6}$/i;

const NAMES: Partial<Record<ChartBlock["form"], string>> = {
  bars: "Colour of the bars",
  histogram: "Colour of the steps",
  line: "Colour of the line",
};

export function ChartColours({
  block,
  source,
  onChange,
}: {
  block: ChartBlock;
  source: DataSource | undefined;
  onChange: (change: Record<string, unknown>) => void;
}) {
  const field = colouredField(block);
  return (
    <>
      {hasOneColour(block) && (
        <OwnColour
          label={NAMES[block.form] ?? "Colour"}
          value={block.color}
          none={
            field === undefined
              ? "Not set: Karta's own colour."
              : "Not set: as on the map where it gives the values colours, else Karta's own. A value's own colour, below, comes first."
          }
          onChange={(color) => onChange({ color })}
        />
      )}
      {field !== undefined && source && (
        <Collapsible
          summary={
            block.colors?.length ? `Colours by value (${block.colors.length})` : "Colours by value"
          }
          triggerClassName="text-sm font-medium text-neutral-800"
        >
          <ValueColours block={block} field={field} source={source} onChange={onChange} />
        </Collapsible>
      )}
    </>
  );
}

/** A colour that may be left to the chart. */
function OwnColour({
  label,
  value,
  now,
  none,
  onChange,
}: {
  label: string;
  value: string | undefined;
  /** What the chart uses without a choice, and where that comes from. */
  now?: { colour: string; from: string } | undefined;
  none?: ReactNode;
  onChange: (color: string | undefined) => void;
}) {
  const row = useRef<HTMLDivElement>(null);
  /** Takes the colour off, and keeps the keyboard at the field that stays. */
  const remove = () => {
    flushSync(() => onChange(undefined));
    row.current?.querySelector<HTMLInputElement>('input[type="text"]')?.focus();
  };
  return (
    <div className="min-w-0 space-y-1">
      <div ref={row} className="flex items-end gap-1">
        <ColorField
          className="min-w-0 flex-1 [overflow-wrap:anywhere] [&>label]:line-clamp-2"
          label={label}
          value={value ?? ""}
          unset={!value}
          placeholder="Not set"
          onChange={onChange}
          onClear={value ? () => onChange(undefined) : undefined}
        />
        {!value && now && (
          <span
            role="img"
            aria-label={`${label}: now ${now.from}`}
            title={`Now ${now.from}`}
            className="my-1.5 ml-1 size-5 shrink-0 rounded outline outline-1 -outline-offset-1 outline-neutral-500/40"
            style={{ background: now.colour }}
          />
        )}
        {value && (
          <IconButton label={`${label}: take the colour off`} onClick={remove}>
            <LuRotateCcw className="size-4" aria-hidden />
          </IconButton>
        )}
      </div>
      {!value && none && <p className="text-xs text-neutral-500">{none}</p>}
    </div>
  );
}

type Found = { values: DataValue[]; more: boolean } | { problem: string };

/** The field's values as the chart would show them, of the whole layer. */
function useValues(block: ChartBlock, field: string): Found | null {
  const ask = useContext(PageContext)?.rows.ask ?? null;
  const [found, setFound] = useState<Found | null>(null);
  // A line's are the most frequent; a part's are the largest by what the chart shows.
  const measure = hasParts(block) ? block.measure : undefined;
  const asked = JSON.stringify([block.id, block.layer, field, measure]);
  useEffect(() => {
    if (!ask) return;
    const stop = new AbortController();
    const [id, layer, name, of] = JSON.parse(asked) as [
      string,
      string,
      string,
      ChartBlock["measure"] | null,
    ];
    const question: ChartBlock = {
      id,
      type: "chart",
      form: "bars",
      layer,
      field: name,
      rows: "all",
      limit: VALUES,
      ...(of && { measure: of }),
    };
    setFound(null);
    ask(question, { bbox: undefined, choices: {} }, stop.signal).then(
      (data) => {
        if (stop.signal.aborted || data.kind !== "parts") return;
        setFound({ values: data.parts.map((part) => part.value), more: data.rest !== null });
      },
      (error: unknown) => {
        if (stop.signal.aborted) return;
        setFound({ problem: error instanceof Error ? error.message : "Something went wrong." });
      },
    );
    return () => stop.abort();
  }, [ask, asked]);
  return ask ? found : { values: [], more: false };
}

function ValueColours({
  block,
  field,
  source,
  onChange,
}: {
  block: ChartBlock;
  field: string;
  source: DataSource;
  onChange: (change: Record<string, unknown>) => void;
}) {
  const page = useContext(PageContext);
  const found = useValues(block, field);
  const [search, setSearch] = useState("");
  const chosen = useMemo(() => block.colors ?? [], [block.colors]);
  const view = page?.layers
    .find((layer) => layer.layerId === block.layer)
    ?.fields.find((item) => item.name === field);
  const values = found && "values" in found ? found.values : [];
  const own = ownColours(block);
  // What the chart shows comes first, as it says itself; without it, as a chart of the whole layer would.
  const drawn = useShown(block.id);
  const most = hasParts(block) ? partsLimit(block) : CHART_LINES;
  const shown = drawn?.map((part) => part.value) ?? values.slice(0, most);
  // A chosen one that the data no longer has among its first stays, to be taken off.
  const all = [
    ...new Map(
      [...shown, ...values, ...chosen.map(({ value }) => value)].map((v) => [textOf(v), v]),
    ).values(),
  ];
  const map = legendColours(page?.legends.get(block.layer));
  const given = partColours(
    shown.map((value) => ({ value })),
    map,
    new Map(),
  );
  const fromMap = given.some((color) => HEX.test(color));
  /** The colour of a value without one of its own. */
  const nowOf = (value: DataValue, at: number) => {
    const text = textOf(value);
    if (block.form === "bars" && block.color) {
      return { colour: block.color, from: "the colour of the bars" };
    }
    const colour =
      drawn?.find((part) => textOf(part.value) === text)?.colour ??
      (fromMap ? (given[at] ?? map.named.get(text)) : undefined);
    if (!colour) return undefined;
    return { colour, from: HEX.test(colour) ? "as on the map" : "one of Karta's own" };
  };

  const set = (value: DataValue, color: string | undefined) => {
    const others = chosen.filter((item) => textOf(item.value) !== textOf(value));
    const at = chosen.findIndex((item) => textOf(item.value) === textOf(value));
    const next = color
      ? others.toSpliced(at === -1 ? others.length : at, 0, { value, color })
      : others;
    onChange({ colors: next.length > 0 ? next : undefined });
  };

  const long = all.length > LONG_LIST;
  const wanted = long ? search.trim().toLowerCase() : "";
  const rows = all.flatMap((value, at) => {
    const label = valueText(value, view);
    return label.toLowerCase().includes(wanted) ? [{ value, label, at }] : [];
  });
  const lists = [
    { name: "In the chart now", rows: rows.filter(({ at }) => at < shown.length) },
    { name: "Not in the chart now", rows: rows.filter(({ at }) => at >= shown.length) },
  ].filter((list) => list.rows.length > 0);
  const root = useRef<HTMLDivElement>(null);
  const full = chosen.length >= CHART_COLORS;
  const name = source.fields.find((item) => item.name === field)?.label ?? field;
  return (
    <div ref={root} className="space-y-3 pt-2">
      <p className="text-xs text-neutral-500">
        A value without a colour here has{" "}
        {block.form === "bars" ? "the colour of the bars where that is set, else " : ""}the one that
        the map gives it, or one of Karta's own. The small square is the colour it has now. These
        colours are for the values of “{name}”: another field or layer, or a chart without them,
        takes the colours off.
      </p>
      {found === null && <Spinner className="size-4 text-neutral-500" label="Loading the values" />}
      {found && "problem" in found && (
        <p role="status" className="text-xs text-amber-800">
          {found.problem}
        </p>
      )}
      {found && "values" in found && all.length === 0 && (
        <p className="text-sm text-neutral-500">The layer has no values here.</p>
      )}
      {long && (
        <TextField
          label="Find a value"
          type="search"
          value={search}
          description={wanted ? `${rows.length} of ${all.length} values` : undefined}
          onChange={(event) => setSearch(event.target.value)}
        />
      )}
      {lists.map((list) => (
        <div key={list.name} className="space-y-2">
          <p className="text-xs font-medium text-neutral-700">{list.name}</p>
          {list.name.startsWith("Not") && (
            <p className="text-xs text-neutral-500">Their colours count when they are shown.</p>
          )}
          <ul aria-label={list.name} className="space-y-3">
            {list.rows.map(({ value, label, at }) => (
              <li key={`${typeof value}:${value}`}>
                <OwnColour
                  label={label}
                  value={own(value)}
                  now={nowOf(value, at)}
                  onChange={(color) => (full && !own(value) ? undefined : set(value, color))}
                />
              </li>
            ))}
          </ul>
        </div>
      ))}
      {found && "values" in found && found.more && (
        <p className="text-xs text-neutral-500">
          The first {VALUES} values of the layer are listed, and those that the chart shows.
        </p>
      )}
      {full && (
        <p className="text-xs text-neutral-500">
          {CHART_COLORS} values have a colour, which is the most.
        </p>
      )}
      {chosen.length > 1 && (
        <Button
          className="w-full"
          onClick={() => {
            // The button goes, so the keyboard goes on from the colours.
            flushSync(() => onChange({ colors: undefined }));
            root.current?.querySelector<HTMLElement>('li input[type="text"]')?.focus();
          }}
        >
          <LuRotateCcw className="size-4" aria-hidden />
          Take all colours off
        </Button>
      )}
    </div>
  );
}
