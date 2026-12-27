/**
 * The style form's line patterns and draw order (D-232): two folded sections of
 * a drawing. What they set is written and read in lines.ts.
 */
import { type ReactNode, useContext, useId, useState } from "react";
import type { Layer } from "../api/types.ts";
import { fieldOptionWithType } from "../layers/fieldText.ts";
import { SelectField } from "../layers/shared.tsx";
import { Collapsible, Radio, RadioGroup, SEGMENTS, TextField } from "../ui/index.tsx";
import {
  DASH_PATTERNS,
  type DashPattern,
  dashFor,
  type LineCap,
  type LineJoin,
  type LineKind,
  type LineLook,
  parseDash,
  patternDash,
  patternOf,
  reachOf,
  tidyLook,
  USUAL_LOOK,
} from "./lines.ts";
import { type Drawing, type GeometryFamily, sizeOf, usesIcon, zoomOf } from "./model.ts";
import { EditorDisabled, goneField, NumberField, sizeAttributes } from "./VisualEditor.tsx";

type SetDrawing = (change: Partial<Omit<Drawing, "id">>) => void;

/** A section that is folded away until one of its settings is used. */
function Folded({ title, open, children }: { title: string; open: boolean; children: ReactNode }) {
  const disabled = useContext(EditorDisabled);
  return (
    <div className="rounded-lg border border-neutral-200 bg-surface p-4">
      <Collapsible
        summary={title}
        // Someone who can't change the style can't open it either, inside the disabled fieldset.
        defaultOpen={open || disabled}
        triggerClassName="text-sm font-semibold text-neutral-900"
      >
        <div className="space-y-4 pt-1">{children}</div>
      </Collapsible>
    </div>
  );
}

const PATTERN_LABEL: Record<DashPattern, string> = {
  short: "Short dashes",
  long: "Long dashes",
  dots: "Dots",
  dashDot: "Dash and dot",
};

/** A piece of line as the map draws it with these dashes and ends. */
function LinePicture({ dash, cap }: { dash: readonly number[] | undefined; cap: LineCap }) {
  const width = 3;
  return (
    <svg aria-hidden="true" viewBox="0 0 72 10" className="h-2.5 w-18 text-neutral-800">
      <line
        x1={3}
        y1={5}
        x2={69}
        y2={5}
        stroke="currentColor"
        strokeWidth={width}
        // Square ends are for the line's own two ends: MapLibre cuts its dashes flat.
        strokeLinecap={dash && cap === "square" ? "butt" : cap}
        strokeDasharray={dash?.map((length) => length * width).join(" ")}
      />
    </svg>
  );
}

const CAPS: { value: LineCap; label: string }[] = [
  { value: "butt", label: "Flat" },
  { value: "round", label: "Round" },
  { value: "square", label: "Square" },
];
const JOINS: { value: LineJoin; label: string }[] = [
  { value: "miter", label: "Sharp" },
  { value: "round", label: "Round" },
  { value: "bevel", label: "Bevelled" },
];

function Choice<V extends string>({
  label,
  help,
  value,
  options,
  onChange,
}: {
  label: string;
  help?: string;
  value: V;
  options: { value: V; label: string }[];
  onChange: (value: V) => void;
}) {
  const id = useId();
  const disabled = useContext(EditorDisabled);
  return (
    <div className="flex flex-col items-start gap-1">
      <span id={id} className="text-sm font-medium text-neutral-800">
        {label}
      </span>
      <RadioGroup
        aria-labelledby={id}
        aria-describedby={help ? `${id}-help` : undefined}
        value={value}
        disabled={disabled}
        onValueChange={onChange}
        className={SEGMENTS}
      >
        {options.map((option) => (
          <Radio
            key={option.value}
            variant="segment"
            value={option.value}
            label={option.label}
            // Three of them fit in half of the form's column.
            className="px-2!"
            disabled={disabled}
          />
        ))}
      </RadioGroup>
      {help && (
        <p id={`${id}-help`} className="text-xs text-neutral-500">
          {help}
        </p>
      )}
    </div>
  );
}

/** Lengths as someone types them. */
const lengths = (dash: readonly number[]) => dash.join(", ");

/** Pixels beyond a tile's edge that it holds of its neighbour (64 of 4096 units): further out nothing is drawn. */
const TILE_REACH = 8;

function LookEditor({
  kind,
  model,
  look,
  onChange,
}: {
  kind: LineKind;
  model: Drawing;
  look: LineLook;
  onChange: (look: LineLook | null) => void;
}) {
  const id = useId();
  const disabled = useContext(EditorDisabled);
  const cap = look.cap ?? USUAL_LOOK[kind].cap;
  const join = look.join ?? USUAL_LOOK[kind].join;
  const change = (part: LineLook) => onChange(tidyLook({ ...look, ...part }, kind));

  const pattern = look.dash ? patternOf(look.dash, cap) : null;
  // "Own" stays chosen while its lengths happen to be a pattern's.
  const [own, setOwn] = useState(false);
  const [text, setText] = useState<string | null>(null);
  /** Lengths that could not be used when the field was left, and why. */
  const [unused, setUnused] = useState<string | null>(null);
  const shown = look.dash ? (own || !pattern ? "own" : pattern) : "solid";
  const typed = text ?? lengths(look.dash ?? []);
  const parsed = parseDash(typed, cap);

  const choose = (value: string) => {
    setText(null);
    setUnused(null);
    setOwn(value === "own");
    const { dash: _old, cap: ends, ...rest } = look;
    // A solid outline has no ends, so it keeps none that can't be seen or changed.
    if (value === "solid")
      onChange(tidyLook({ ...rest, ...(kind === "line" && ends && { cap: ends }) }, kind));
    else if (value === "own") change({ dash: look.dash ?? patternDash("long", cap) });
    else change({ dash: patternDash(value as DashPattern, cap) });
  };

  const width =
    kind === "outline"
      ? model.strokeWidth
      : sizeOf(model)
        ? Math.max(...(sizeOf(model)?.width ?? []))
        : model.lineWidth;
  const byField = kind === "line" && sizeOf(model) !== null;
  const grown = Math.max(1, zoomOf(model)?.factor ?? 1);
  const reach = look.offset ? reachOf(look.offset, width, grown) : 0;
  const line = kind === "line" ? "line" : "outline";

  return (
    <>
      {width === 0 && (
        <p className="text-xs text-amber-800">
          The {line} is 0 px wide, so nothing of this is seen. Set its width under Appearance.
        </p>
      )}
      <div className="space-y-2">
        {/* By an element: the fieldset around the form would take the place of an `aria-label`. */}
        <span id={id} className="block text-sm font-medium text-neutral-800">
          {kind === "line" ? "Line pattern" : "Outline pattern"}
        </span>
        <RadioGroup
          aria-labelledby={id}
          value={shown}
          disabled={disabled}
          onValueChange={choose}
          className="grid grid-cols-2 gap-2 @md:grid-cols-3"
        >
          {(["solid", ...DASH_PATTERNS] as const).map((name) => (
            <Radio
              key={name}
              variant="card"
              value={name}
              className="p-2"
              disabled={disabled}
              label={
                <span className="flex flex-col gap-1">
                  {name === "solid" ? "Solid" : PATTERN_LABEL[name]}
                  <LinePicture
                    dash={name === "solid" ? undefined : patternDash(name, cap)}
                    cap={cap}
                  />
                </span>
              }
            />
          ))}
          <Radio
            variant="card"
            value="own"
            className="p-2"
            disabled={disabled}
            label="Own"
            description="Type the lengths."
          />
        </RadioGroup>
        {shown === "own" && (
          <TextField
            label="Dash and gap lengths"
            description={
              cap === "round"
                ? "A dash, a gap, a dash, a gap… in line widths. Round ends add half a width to both ends of a dash, so a dash of 0 is a dot."
                : "A dash, a gap, a dash, a gap… in line widths: 4, 2 is a dash four times as long as the line is wide."
            }
            error={parsed.ok ? undefined : parsed.error}
            // What is drawn: the last lengths that were right. Always there, as the input is made
            // anew, without its focus, when what is beside it comes or goes.
            beside={<LinePicture dash={look.dash} cap={cap} />}
            value={typed}
            disabled={disabled}
            inputMode="text"
            autoComplete="off"
            spellCheck={false}
            // As a number field does: what can't be used doesn't stay behind, looking saved.
            onBlur={() => {
              if (text !== null && !parsed.ok)
                setUnused(
                  `${text.trim() ? `“${text.trim()}” was not used. ` : ""}${parsed.error} The last lengths that work are back.`,
                );
              setText(null);
            }}
            onChange={(event) => {
              const next = event.target.value;
              setText(next);
              setUnused(null);
              const read = parseDash(next, cap);
              if (read.ok) change({ dash: read.dash });
            }}
          />
        )}
        {shown === "own" && (
          <p role="status" className="text-xs text-amber-800 empty:hidden">
            {unused}
          </p>
        )}
        {look.dash && (
          <p className="text-xs text-neutral-500">
            {byField
              ? "Dashes are as long as the line is wide: a wide line has longer dashes than a thin one. "
              : "Dashes get longer with a wider line. "}
            While zooming in, dashes grow to twice their length, then start again at the next whole
            zoom. The edge of a map tile can cut a dash.
            {kind === "outline" &&
              " Where two polygons share a border, both draw it, and one's dashes can fill the other's gaps."}
          </p>
        )}
      </div>
      <div className="grid gap-4 @md:grid-cols-2">
        {(kind === "line" || look.dash) && (
          <Choice
            label={kind === "line" ? "Ends" : "Ends of the dashes"}
            value={cap}
            // An outline has no ends of its own, which is all that square ones change.
            options={
              kind === "line" || cap === "square"
                ? CAPS
                : CAPS.filter((option) => option.value !== "square")
            }
            onChange={(next) => {
              setText(null);
              setUnused(null);
              change({ cap: next, ...(look.dash && { dash: dashFor(look.dash, cap, next) }) });
            }}
          />
        )}
        <Choice
          label="Corners"
          value={join}
          options={JOINS}
          onChange={(next) => change({ join: next })}
        />
        <div className="space-y-1">
          <NumberField
            label="Blur (px)"
            value={look.blur ?? 0}
            min={0}
            max={50}
            step={0.5}
            onChange={(blur) => change({ blur })}
          />
          <p className="text-xs text-neutral-500">
            Fades the edges. For a glow, half the {line}'s width; more makes it fainter.
          </p>
        </div>
        <div className="space-y-1">
          <NumberField
            label={kind === "line" ? "Offset to the right (px)" : "Offset inwards (px)"}
            value={look.offset ?? 0}
            min={-20}
            max={20}
            step={0.5}
            onChange={(offset) => change({ offset })}
          />
          <p className="text-xs text-neutral-500">
            {kind === "line"
              ? "Seen in the direction the line was drawn; less than 0 is to the left. Labels stay at the line's own place."
              : "Less than 0 is outwards."}
            {byField && " It moves the middle of the line, by the same for thin and wide lines."} A
            large offset can make small crosses at sharp corners.
          </p>
          {reach > TILE_REACH && (
            <p className="text-xs text-amber-800">
              The {line}'s far edge is {Math.round(reach * 10) / 10} px from its place
              {grown > 1 && " when zoomed in"}.{" "}
              {kind === "line"
                ? `Beyond ${TILE_REACH} px, a line can be cut where two map tiles meet.`
                : `Beyond ${TILE_REACH} px, an outline can show the edges of map tiles as lines.`}
            </p>
          )}
        </div>
      </div>
    </>
  );
}

/** Dashes, ends, corners, blur and offset: of lines, of a polygon's outline, or of both. */
export function LineSections({
  family,
  model,
  set,
}: {
  family: GeometryFamily;
  model: Drawing;
  set: SetDrawing;
}) {
  const both = family === "geometry";
  return (
    <>
      {(family === "line" || both) && (
        <Folded
          title={both ? "Lines: pattern, ends and offset" : "Pattern, ends and offset"}
          open={Boolean(model.line)}
        >
          <LookEditor
            kind="line"
            model={model}
            look={model.line ?? {}}
            onChange={(line) => set({ line })}
          />
        </Folded>
      )}
      {(family === "polygon" || both) && (
        <Folded
          title={
            both ? "Outlines: pattern, corners and offset" : "Outline: pattern, corners and offset"
          }
          open={Boolean(model.outline)}
        >
          <LookEditor
            kind="outline"
            model={model}
            look={model.outline ?? {}}
            onChange={(outline) => set({ outline })}
          />
        </Folded>
      )}
    </>
  );
}

/** The choice that no field's name can be. */
const AS_DATA = "\u0000data";

/**
 * Which features lie on top. Circles that were sized from a field before
 * D-232 have the small ones on top by their size; a choice here takes that order's place.
 */
export function OrderSection({
  layer,
  family,
  model,
  set,
}: {
  layer: Layer;
  family: GeometryFamily;
  model: Drawing;
  set: SetDrawing;
}) {
  const disabled = useContext(EditorDisabled);
  const attributes = sizeAttributes(layer);
  // An icon has no order here.
  if (family === "point" && usesIcon(model)) return null;
  const order = model.order ?? null;
  const size = family === "line" || family === "polygon" ? null : sizeOf(model);
  /** What draws while nothing is chosen: the order that comes with the size. */
  const bySize = size && !order ? size.attribute : null;
  const attribute = order ? order.attribute : "";
  const top = order?.top ?? "small";
  const known = attributes.some((item) => item.name === attribute);
  return (
    <Folded title="Draw order" open={order !== null && order.attribute !== size?.attribute}>
      <SelectField
        disabled={disabled || (attributes.length === 0 && !order)}
        label="Which features lie on top"
        description={
          attributes.length === 0
            ? "Needs a numeric attribute."
            : "Where features overlap, by a number in the data."
        }
        value={bySize !== null ? "" : attribute || (size ? AS_DATA : "")}
        error={goneField(layer, attribute)}
        options={[
          // For circles alone the size's own field says the same, and better.
          ...(size && (bySize !== null || family === "geometry")
            ? [{ value: "", label: "Small circles, from their size" }]
            : []),
          { value: size ? AS_DATA : "", label: "As the data has them" },
          ...attributes.map((item) => ({
            value: item.name,
            label: fieldOptionWithType(layer, item),
          })),
          ...(attribute && !known ? [{ value: attribute, label: attribute }] : []),
        ]}
        onChange={(event) => {
          const { value } = event.target;
          if (value === "") set({ order: null });
          else if (value === AS_DATA) set({ order: { attribute: "", top: "small" } });
          // Chosen by name, also the size's own field: then every shape follows it.
          else set({ order: { attribute: value, top } });
        }}
      />
      {(attribute || bySize) && (
        <Choice
          label="On top"
          value={top}
          options={[
            { value: "small", label: "Small values" },
            { value: "large", label: "Large values" },
          ]}
          onChange={(next) => set({ order: { attribute: attribute || (bySize ?? ""), top: next } })}
          help={
            bySize
              ? // The size's own order takes a missing value for its smallest one.
                `Features without a value are drawn smallest, so they lie on top.${family === "geometry" ? " This is for circles; choose a field to order lines and polygons too." : ""}`
              : "Features without a value lie at the bottom."
          }
        />
      )}
      {attribute && family !== "point" && (
        <p className="text-xs text-neutral-500">
          {family === "polygon" && "Fills are ordered; outlines lie above them all. "}
          Seen where colours or widths differ. On a layer with very many features the map takes
          longer to draw.
        </p>
      )}
    </Folded>
  );
}
