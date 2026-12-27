/** The histogram and the line chart (D-214): our own SVG, each with a table of its numbers. */
import type { BlockData } from "@karta/job-types/map-data";
import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { FieldView } from "../../fields/format.ts";
import { FOCUS } from "../blocks.tsx";
import { allSteps, REST_COLOUR, shortNumber, stepText, ticks } from "./values.ts";

const HEIGHT = 150;
const PAD = { top: 8, right: 8, bottom: 20 };

/** The width it has on the page, so that its texts are never stretched. */
function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(280);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => element.offsetWidth > 0 && setWidth(element.offsetWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

interface Tip {
  title: string;
  rows: { colour: string; value: string; name: string | null }[];
}

/**
 * A plot with places along its axis: the pointer and the arrow keys go from one to
 * the next, and a box says what is there.
 */
function Plot({
  label,
  scale,
  places,
  starts,
  tip,
  table,
  draw,
}: {
  label: string;
  /** Round numbers of the upright axis. */
  scale: number[];
  places: number;
  /** Texts below, by the place they stand at. */
  starts: { at: number; text: string }[];
  tip: (place: number) => Tip;
  table: { head: string[]; rows: string[][] };
  draw: (at: {
    x: (place: number) => number;
    y: (value: number) => number;
    band: number;
    place: number | null;
  }) => ReactNode;
}) {
  const [ref, width] = useWidth();
  const [place, setPlace] = useState<number | null>(null);
  const [asTable, setAsTable] = useState(false);
  const texts = scale.map(shortNumber);
  const left = 8 + Math.max(...texts.map((text) => text.length)) * 6.5;
  const low = scale[0] ?? 0;
  const high = scale.at(-1) ?? 1;
  const inner = Math.max(10, width - left - PAD.right);
  const band = inner / Math.max(1, places);
  const x = (at: number) => left + (at + 0.5) * band;
  const y = (value: number) =>
    PAD.top + (1 - (value - low) / (high - low || 1)) * (HEIGHT - PAD.top - PAD.bottom);
  const last = places - 1;
  const follow = (event: PointerEvent<SVGSVGElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const at = Math.floor((event.clientX - box.left - left) / band);
    setPlace(places > 0 ? Math.min(last, Math.max(0, at)) : null);
  };
  const onKey = (event: KeyboardEvent) => {
    const steps: Record<string, number> = {
      ArrowLeft: (place ?? places) - 1,
      ArrowRight: (place ?? -1) + 1,
      Home: 0,
      End: last,
    };
    const next = steps[event.key];
    if (event.key === "Escape") setPlace(null);
    if (next === undefined || places === 0) return;
    event.preventDefault();
    setPlace(Math.min(last, Math.max(0, next)));
  };
  const shown = place !== null && place <= last ? place : null;
  const said = shown === null ? null : tip(shown);
  const middle = shown === null ? 0 : x(shown);
  return (
    <div>
      {asTable ? (
        <div className="max-h-48 overflow-auto">
          <table className="w-full text-xs">
            <thead>
              <tr>
                {table.head.map((text, at) => (
                  <th
                    key={text}
                    scope="col"
                    className={`sticky top-0 bg-surface py-0.5 font-medium ${at === 0 ? "text-left" : "pl-2 text-right"}`}
                  >
                    {text}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {table.rows.map(([first = "", ...rest]) => (
                <tr key={first} className="border-t border-neutral-200">
                  <th scope="row" className="py-0.5 text-left font-normal">
                    {first}
                  </th>
                  {rest.map((text, at) => (
                    <td key={table.head[at + 1]} className="pl-2 text-right tabular-nums">
                      {text}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div ref={ref} className="relative">
          <svg
            role="img"
            aria-label={`${label}. The arrow keys read its values, and it can be shown as a table.`}
            width={width}
            height={HEIGHT}
            // biome-ignore lint/a11y/noNoninteractiveTabindex: The arrow keys read the values.
            tabIndex={0}
            onPointerMove={follow}
            onPointerDown={follow}
            onPointerLeave={() => setPlace(null)}
            onKeyDown={onKey}
            onBlur={() => setPlace(null)}
            className={`block max-w-full touch-pan-y rounded-sm ${FOCUS}`}
          >
            {scale.map((value, at) => (
              <g key={value}>
                <line
                  x1={left}
                  x2={width - PAD.right}
                  y1={y(value)}
                  y2={y(value)}
                  className={value === 0 ? "stroke-neutral-400" : "stroke-neutral-200"}
                />
                <text
                  x={left - 5}
                  y={y(value) + 3.5}
                  textAnchor="end"
                  className="fill-neutral-600 text-[11px] tabular-nums"
                >
                  {texts[at]}
                </text>
              </g>
            ))}
            {starts.map(({ at, text }, index) => (
              <text
                key={at}
                x={
                  index === 0 && starts.length > 1
                    ? left
                    : index === starts.length - 1 && index > 0
                      ? width - PAD.right
                      : x(at)
                }
                y={HEIGHT - 5}
                textAnchor={
                  starts.length === 1
                    ? "middle"
                    : index === 0
                      ? "start"
                      : index === starts.length - 1
                        ? "end"
                        : "middle"
                }
                className="fill-neutral-600 text-[11px]"
              >
                {text}
              </text>
            ))}
            {draw({ x, y, band, place: shown })}
          </svg>
          {said && (
            <div
              role="status"
              className="pointer-events-none absolute top-0 z-10 w-max max-w-[70%] rounded-md border border-neutral-200 bg-surface px-2 py-1 text-xs text-neutral-900 shadow-md"
              style={middle < width / 2 ? { left: middle + 10 } : { right: width - middle + 10 }}
            >
              <p className="text-neutral-600">{said.title}</p>
              {said.rows.map((row) => (
                <p key={row.name ?? ""} className="flex items-center gap-1.5">
                  <span className="h-0.5 w-3 shrink-0" style={{ background: row.colour }} />
                  <span className="font-semibold tabular-nums">{row.value}</span>
                  {row.name && (
                    <span className="min-w-0 truncate text-neutral-600">{row.name}</span>
                  )}
                </p>
              ))}
            </div>
          )}
        </div>
      )}
      <button
        type="button"
        aria-pressed={asTable}
        onClick={() => setAsTable(!asTable)}
        className={`float-right mt-1.5 text-xs text-link underline underline-offset-2 hover:text-link-strong ${FOCUS}`}
      >
        {asTable ? "Chart" : "Table"}
      </button>
    </div>
  );
}

/** Of a chart with one colour. */
export const ACCENT = "var(--color-primary-600)";
const rowsText = (n: number) => `${n.toLocaleString()} ${n === 1 ? "row" : "rows"}`;

export function Histogram({
  data: { from, step, counts },
  field,
  colour = ACCENT,
}: {
  data: Extract<BlockData, { kind: "histogram" }>;
  field: FieldView | undefined;
  colour?: string | undefined;
}) {
  if (counts.length === 0) return null;
  const { prefix = "", suffix = "", thousands = false } = field?.format ?? {};
  const edge = (at: number) => {
    const value = Number((from + at * step).toPrecision(12));
    return `${prefix}${value.toLocaleString(undefined, { maximumFractionDigits: 6, useGrouping: thousands || Math.abs(value) >= 10_000 })}${suffix}`;
  };
  const range = (at: number) => `${edge(at)} to ${edge(at + 1)}`;
  const middle = Math.floor(counts.length / 2);
  return (
    <Plot
      label={`How often each size of ${field?.label ?? field?.name ?? "the field"} comes`}
      scale={ticks(0, Math.max(...counts))}
      places={counts.length}
      starts={[
        { at: 0, text: edge(0) },
        // The edge at the middle place's left, near enough for a mark between the two.
        ...(counts.length > 7 && counts.length % 2 === 0
          ? [{ at: middle - 0.5, text: edge(middle) }]
          : []),
        ...(counts.length > 1 ? [{ at: counts.length - 1, text: edge(counts.length) }] : []),
      ]}
      tip={(at) => ({
        title: range(at),
        rows: [{ colour, value: rowsText(counts[at] ?? 0), name: null }],
      })}
      table={{
        head: ["From, to", "Rows"],
        rows: counts.map((n, at) => [range(at), n.toLocaleString()]),
      }}
      draw={({ x, y, band, place }) =>
        counts.map((n, at) => {
          const gap = band > 6 ? 2 : 0.5;
          const height = y(0) - y(n);
          if (height <= 0) return null;
          const r = Math.min(4, (band - gap) / 2, height);
          const [l, t, w] = [x(at) - band / 2 + gap / 2, y(n), band - gap];
          return (
            <path
              // biome-ignore lint/suspicious/noArrayIndexKey: A step is its place.
              key={at}
              d={`M ${l} ${y(0)} V ${t + r} q 0 ${-r} ${r} ${-r} H ${l + w - r} q ${r} 0 ${r} ${r} V ${y(0)} Z`}
              className={place !== null && place !== at ? "opacity-60" : ""}
              style={{ fill: colour }}
            />
          );
        })
      }
    />
  );
}

type LineData = Extract<BlockData, { kind: "line" }>;

export function Lines({
  data: { every, lines },
  value,
  name,
  colours,
  alone = ACCENT,
  adds,
}: {
  data: LineData;
  value: (y: number | null) => string;
  name: (line: LineData["lines"][number]) => string;
  /** Of the lines, for more than one. */
  colours: readonly string[];
  /** Of a line that is the only one. */
  alone?: string | undefined;
  /** A step without rows is 0, not unknown. */
  adds: boolean;
}) {
  const days = lines.flatMap((line) => line.points.map(([day]) => day)).sort();
  const [first] = days;
  const last = days.at(-1);
  if (!first || !last) return null;
  const steps = allSteps(first, last, every);
  const drawn = lines.map((line, at) => {
    const points = new Map(line.points);
    return {
      name: name(line),
      colour: line.rest ? REST_COLOUR : lines.length === 1 ? alone : (colours[at] ?? REST_COLOUR),
      values: steps.map((day) => points.get(day) ?? (adds ? 0 : null)),
    };
  });
  const all = drawn.flatMap((line) => line.values.filter((v) => v !== null));
  const named = drawn.length > 1;
  const middle = Math.floor((steps.length - 1) / 2);
  const marks =
    steps.length > 6
      ? [0, middle, steps.length - 1]
      : steps.length > 1
        ? [0, steps.length - 1]
        : [0];
  return (
    <>
      <Plot
        label={`By ${every}, from ${stepText(first, every)} to ${stepText(last, every)}`}
        scale={ticks(Math.min(...all), Math.max(...all))}
        places={steps.length}
        starts={marks.map((at) => ({ at, text: stepText(steps[at] ?? first, every) }))}
        tip={(at) => ({
          title: `${every === "week" ? "Week of " : ""}${stepText(steps[at] ?? first, every)}`,
          rows: drawn.map((line) => ({
            colour: line.colour,
            value: value(line.values[at] ?? null),
            name: named ? line.name : null,
          })),
        })}
        table={{
          head: ["", ...drawn.map((line) => line.name)],
          rows: steps.map((day, at) => [
            stepText(day, every),
            ...drawn.map((line) => value(line.values[at] ?? null)),
          ]),
        }}
        draw={({ x, y, place }) => (
          <>
            {place !== null && (
              <line
                x1={x(place)}
                x2={x(place)}
                y1={PAD.top}
                y2={HEIGHT - PAD.bottom}
                className="stroke-neutral-400"
              />
            )}
            {drawn.map((line) => (
              <g key={line.name}>
                <path
                  d={linePath(line.values, x, y)}
                  fill="none"
                  strokeWidth={2}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  style={{ stroke: line.colour }}
                />
                {line.values.map((v, at) =>
                  // A point alone has no line to be seen by.
                  v !== null &&
                  (at === place ||
                    ((line.values[at - 1] ?? null) === null &&
                      (line.values[at + 1] ?? null) === null)) ? (
                    <circle
                      // biome-ignore lint/suspicious/noArrayIndexKey: A step is its place.
                      key={at}
                      cx={x(at)}
                      cy={y(v)}
                      r={4}
                      strokeWidth={2}
                      style={{ fill: line.colour, stroke: "var(--color-surface)" }}
                    />
                  ) : null,
                )}
              </g>
            ))}
          </>
        )}
      />
      {named && (
        <ul className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-neutral-700">
          {drawn.map((line) => (
            <li key={line.name} className="flex min-w-0 items-center gap-1.5">
              <span
                aria-hidden
                className="h-0.5 w-3 shrink-0"
                style={{ background: line.colour }}
              />
              <span className="min-w-0 truncate">{line.name}</span>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** With a break where a step has no value. */
export function linePath(
  values: readonly (number | null)[],
  x: (place: number) => number,
  y: (value: number) => number,
): string {
  let open = false;
  return values
    .flatMap((value, at) => {
      if (value === null) {
        open = false;
        return [];
      }
      const command = open ? "L" : "M";
      open = true;
      return [`${command}${x(at).toFixed(1)} ${y(value).toFixed(1)}`];
    })
    .join(" ");
}
