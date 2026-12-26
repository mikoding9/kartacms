/** A filter on a map's page (D-213). */
import {
  type BlockData,
  type Choice,
  type DataPart,
  type DataValue,
  type FilterBlock,
  MAX_CHOSEN,
} from "@karta/job-types/map-data";
import { useEffect, useId, useRef, useState } from "react";
import type { FieldView } from "../../fields/format.ts";
import { FOCUS } from "../blocks.tsx";
import { usePage } from "../context.ts";
import { Answer } from "./DataBlocks.tsx";
import { useRows } from "./rows.ts";
import { valueText } from "./values.ts";

type Choose = (choice: Choice | null) => void;

export function FilterView({ block }: { block: FilterBlock }) {
  const { layers, rows: page } = usePage();
  const rows = useRows(block);
  const field = layers
    .find((l) => l.layerId === block.layer)
    ?.fields.find((f) => f.name === block.field);
  const label = field?.label || block.field;
  const choice = page.choices[block.id];
  const choose: Choose = (next) => page.onChoose(block.id, next);
  if (block.form === "switch") {
    return (
      <label className="flex cursor-pointer items-start gap-2 py-0.5 text-sm">
        <input
          type="checkbox"
          role="switch"
          checked={choice !== undefined}
          aria-checked={choice !== undefined}
          onChange={(event) => choose(event.target.checked ? { on: true } : null)}
          className={`mt-[3px] size-3.5 shrink-0 accent-primary-600 ${FOCUS}`}
        />
        <span className="min-w-0 [overflow-wrap:anywhere]">{block.label || label}</span>
      </label>
    );
  }
  return (
    <fieldset className="min-w-0">
      <legend className={block.heading ? "sr-only" : "mb-1 text-xs font-medium text-neutral-600"}>
        {label}
      </legend>
      <Answer rows={rows} height={block.form === "values" ? 90 : 34}>
        {(data) =>
          data.kind === "parts" ? (
            <Values data={data} choice={choice} field={field} choose={choose} />
          ) : data.kind === "range" || data.kind === "dates" ? (
            <Ends key={data.kind} data={data} choice={choice} field={field} choose={choose} />
          ) : null
        }
      </Answer>
      {choice && (
        <button
          type="button"
          onClick={() => choose(null)}
          className={`mt-1 text-xs text-link underline underline-offset-2 hover:text-link-strong ${FOCUS}`}
        >
          Show all
        </button>
      )}
    </fieldset>
  );
}

/** From this many values on, the list has a box to find one. */
const FIND_FROM = 12;

function Values({
  data: { parts, rest },
  choice,
  field,
  choose,
}: {
  data: Extract<BlockData, { kind: "parts" }>;
  choice: Choice | undefined;
  field: FieldView | undefined;
  choose: Choose;
}) {
  const [find, setFind] = useState("");
  const chosen = choice && "in" in choice ? choice.in : [];
  // What is chosen stays in the list, also when no row with it is left.
  const gone = chosen.filter((value) => !parts.some((part) => part.value === value));
  const all: DataPart[] = [...gone.map((value) => ({ value, y: 0 })), ...parts];
  const wanted = find.trim().toLowerCase();
  const shown = all.filter((part) => valueText(part.value, field).toLowerCase().includes(wanted));
  const toggle = (value: DataValue, on: boolean) => {
    const next = on ? [...chosen, value] : chosen.filter((v) => v !== value);
    if (next.length <= MAX_CHOSEN) choose(next.length > 0 ? { in: next } : null);
  };
  return (
    <>
      {all.length >= FIND_FROM && (
        <input
          type="search"
          aria-label="Find a value"
          placeholder="Find a value"
          value={find}
          onChange={(event) => setFind(event.target.value)}
          className={`mb-1 ${INPUT}`}
        />
      )}
      <div className="max-h-52 overflow-y-auto">
        {shown.map((part) => (
          <label
            key={`${typeof part.value}:${part.value}`}
            className="flex cursor-pointer items-start gap-1.5 py-0.5 text-sm pointer-coarse:py-1.5"
          >
            <input
              type="checkbox"
              checked={chosen.includes(part.value)}
              disabled={part.inexact}
              onChange={(event) => toggle(part.value, event.target.checked)}
              className={`mt-[3px] ml-0.5 size-3.5 shrink-0 accent-primary-600 ${FOCUS}`}
            />
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              {valueText(part.value, field)}
            </span>
            <span className="shrink-0 pr-1 text-xs leading-5 text-neutral-600 tabular-nums">
              {(part.y ?? 0).toLocaleString()}
            </span>
          </label>
        ))}
        {all.length === 0 && <p className="text-xs text-neutral-600">Nothing to choose from.</p>}
      </div>
      {rest && (
        <p className="mt-1 text-xs text-neutral-600">
          The {parts.length} most frequent; {rest.values.toLocaleString()} more are not listed.
        </p>
      )}
    </>
  );
}

const INPUT = `w-full min-w-0 rounded-md border border-neutral-300 bg-surface px-2 py-1 text-sm text-neutral-900 placeholder:text-neutral-500 ${FOCUS}`;
const TYPING_MS = 500;

/**
 * The smallest or the largest there is, as the box could take it: a number with the
 * decimals of its field's format, and without its unit and separators.
 */
export function endHint(value: number | string | null, field: FieldView | undefined) {
  if (value === null) return undefined;
  const decimals = field?.kind === "number" ? field.format?.decimals : undefined;
  if (typeof value !== "number" || decimals === undefined) return String(value);
  const text = value.toFixed(decimals);
  // No "-0.0" for a small negative number.
  return Number(text) === 0 ? text.replace("-", "") : text;
}

/** The two ends of a range of numbers or dates; an empty one is open. */
function Ends({
  data,
  choice,
  field,
  choose,
}: {
  data: Extract<BlockData, { kind: "range" | "dates" }>;
  choice: Choice | undefined;
  field: FieldView | undefined;
  choose: Choose;
}) {
  const id = useId();
  const dates = data.kind === "dates";
  const set = choice && ("from" in choice || "to" in choice) ? choice : {};
  const text = (value: number | string | undefined) => (value === undefined ? "" : String(value));
  const [ends, setEnds] = useState({ from: text(set.from), to: text(set.to) });
  // Cleared, or chosen, from outside.
  const outside = `${text(set.from)}|${text(set.to)}`;
  const [seen, setSeen] = useState(outside);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  if (seen !== outside) {
    setSeen(outside);
    setEnds({ from: text(set.from), to: text(set.to) });
  }
  const change = (next: typeof ends) => {
    setEnds(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const read = (value: string) => (value === "" ? undefined : dates ? value : Number(value));
      const [from, to] = [read(next.from), read(next.to)];
      choose(
        from === undefined && to === undefined
          ? null
          : { ...(from !== undefined && { from }), ...(to !== undefined && { to }) },
      );
    }, TYPING_MS);
  };
  const end = (which: "from" | "to", hint: number | string | null) => (
    <span className="flex min-w-28 flex-1 flex-col">
      <label htmlFor={`${id}-${which}`} className="text-xs text-neutral-600">
        {which === "from" ? "From" : "To"}
      </label>
      <input
        id={`${id}-${which}`}
        type={dates ? "date" : "number"}
        step="any"
        placeholder={endHint(hint, field)}
        {...(dates && data.min && data.max ? { min: data.min, max: data.max } : {})}
        value={ends[which]}
        onChange={(event) => change({ ...ends, [which]: event.target.value })}
        className={INPUT}
      />
    </span>
  );
  const crossed =
    ends.from !== "" &&
    ends.to !== "" &&
    (dates ? ends.from > ends.to : Number(ends.from) > Number(ends.to));
  return (
    <>
      <div className="flex flex-wrap gap-2">
        {end("from", data.min)}
        {end("to", data.max)}
      </div>
      {crossed && (
        <p role="status" className="mt-1 text-xs text-neutral-600">
          The first is after the second, so nothing shows.
        </p>
      )}
    </>
  );
}
