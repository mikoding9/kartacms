/**
 * The visual controls of a data raster's style (D-104): the colour-relief
 * ramp (presets, stops, continuous or classes, nodata) with its legend, and
 * the hillshade. Stateless: the model is read from the spec on each render
 * and every change writes a new spec (relief.ts).
 */
import { useId, useState } from "react";
import { LuPlus, LuTrash2 } from "react-icons/lu";
import type { StyleSpec } from "../api/types.ts";
import { Alert, Button, ColorField } from "../ui/index.tsx";
import {
  addRelief,
  HILLSHADE_DEFAULTS,
  type HillshadeProperty,
  hillshadePaint,
  legendGradient,
  presetStops,
  RAMP_PRESETS,
  type ReliefContext,
  type ReliefModel,
  readRelief,
  reliefIndex,
  reliefResampling,
  setHillshade,
  setHillshadePaint,
  setReliefResampling,
  sortStops,
  writeRelief,
} from "./relief.ts";

const HEX = /^#[0-9a-fA-F]{6}$/;
const formatNumber = (value: number) =>
  value.toLocaleString(undefined, { maximumSignificantDigits: 6 });

export function ReliefControls({
  spec,
  context,
  disabled,
  onChange,
}: {
  spec: StyleSpec;
  context: ReliefContext;
  disabled: boolean;
  onChange: (spec: StyleSpec) => void;
}) {
  return (
    <div className="space-y-4">
      {reliefIndex(spec) === -1 ? (
        <div className="space-y-2 rounded-lg border border-neutral-200 bg-surface p-4">
          <p className="text-sm text-neutral-700">This style has no colour relief.</p>
          <Button disabled={disabled} onClick={() => onChange(addRelief(spec, context))}>
            Add colour relief
          </Button>
        </div>
      ) : (
        <ReliefSection spec={spec} context={context} disabled={disabled} onChange={onChange} />
      )}
      <HillshadeSection spec={spec} disabled={disabled} onChange={onChange} />
    </div>
  );
}

function ReliefSection({
  spec,
  context,
  disabled,
  onChange,
}: {
  spec: StyleSpec;
  context: ReliefContext;
  disabled: boolean;
  onChange: (spec: StyleSpec) => void;
}) {
  const presetId = useId();
  const pixelsId = useId();
  const model = readRelief(spec, context);
  if (!model) {
    return (
      <Alert tone="info">
        The colour is set by an expression the controls cannot read. Edit it as JSON.
      </Alert>
    );
  }
  const set = (next: Partial<ReliefModel>) =>
    onChange(writeRelief(spec, { ...model, ...next }, context));
  const stops = model.stops;

  function addStop() {
    const last = stops[stops.length - 1];
    const before = stops[stops.length - 2];
    const step = last && before ? last.value - before.value : (context.max - context.min) / 4 || 1;
    const value = last ? Number((last.value + step).toPrecision(12)) : context.min;
    set({ stops: [...stops, { value, color: last?.color ?? "#808080" }] });
  }

  return (
    <fieldset
      disabled={disabled}
      className="min-w-0 space-y-4 rounded-lg border border-neutral-200 bg-surface p-4"
    >
      <legend className="sr-only">Colour relief</legend>
      <h3 className="text-sm font-semibold text-neutral-900">Colour relief</h3>
      <div className="flex flex-wrap items-end gap-4">
        <div className="flex flex-col gap-1">
          <label htmlFor={presetId} className="text-sm font-medium text-neutral-800">
            Ramp
          </label>
          <select
            id={presetId}
            value=""
            onChange={(event) => {
              const preset = RAMP_PRESETS.find((item) => item.id === event.target.value);
              if (preset) {
                set({ stops: presetStops(preset.colors, model.mode, context.min, context.max) });
              }
            }}
            className="w-56 rounded-md border border-neutral-300 bg-surface px-3 py-1.5 text-sm"
          >
            <option value="">Apply a ramp…</option>
            {RAMP_PRESETS.map((preset) => (
              <option key={preset.id} value={preset.id}>
                {preset.label}
              </option>
            ))}
          </select>
        </div>
        <fieldset className="inline-flex rounded-md border border-neutral-300 bg-surface p-0.5">
          <legend className="sr-only">Colouring</legend>
          {(
            [
              ["continuous", "Continuous"],
              ["classes", "Classes"],
            ] as const
          ).map(([mode, label]) => (
            <label
              key={mode}
              className={
                "cursor-pointer rounded px-3 py-1 text-sm font-medium has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-primary-600 " +
                (model.mode === mode
                  ? "bg-primary-600 text-on-primary"
                  : "text-neutral-700 hover:bg-neutral-100")
              }
            >
              <input
                type="radio"
                className="sr-only"
                name="relief-mode"
                checked={model.mode === mode}
                onChange={() => set({ mode })}
              />
              {label}
            </label>
          ))}
        </fieldset>
        <div className="flex flex-col gap-1">
          <label htmlFor={pixelsId} className="text-sm font-medium text-neutral-800">
            Pixels
          </label>
          <select
            id={pixelsId}
            value={reliefResampling(spec)}
            onChange={(event) =>
              onChange(setReliefResampling(spec, event.target.value as "linear" | "nearest"))
            }
            className="w-44 rounded-md border border-neutral-300 bg-surface px-3 py-1.5 text-sm"
          >
            <option value="nearest">Sharp (nearest)</option>
            <option value="linear">Smooth (linear)</option>
          </select>
        </div>
      </div>
      {reliefResampling(spec) === "linear" && (
        <p className="text-xs text-neutral-500">
          Smooth blends neighbouring values, so edges next to nodata show a rim of in-between
          colours.
        </p>
      )}
      <p className="text-xs text-neutral-500">
        {model.mode === "classes"
          ? "Each colour starts at its value and runs to the next one."
          : "Colours blend between the values."}
      </p>

      <Legend model={model} context={context} />

      <table className="w-full text-left text-sm">
        <caption className="sr-only">Stops</caption>
        <thead className="text-xs text-neutral-600">
          <tr>
            <th scope="col" className="pb-1 font-medium">
              {model.mode === "classes" ? "From" : "Value"}
            </th>
            <th scope="col" className="pb-1 font-medium">
              Colour
            </th>
            <th scope="col" className="pb-1">
              <span className="sr-only">Remove</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {stops.map((stop, index) => (
            <tr
              // biome-ignore lint/suspicious/noArrayIndexKey: rows are positions in a sorted list.
              key={index}
            >
              <td className="py-1 pr-2">
                <NumberInput
                  label={`Value of stop ${index + 1}`}
                  value={stop.value}
                  onCommit={(value) =>
                    set({
                      stops: sortStops(
                        stops.map((item, at) => (at === index ? { ...item, value } : item)),
                      ),
                    })
                  }
                />
              </td>
              <td className="py-1 pr-2">
                <ColorField
                  label={`Colour of stop ${index + 1}`}
                  className="[&>label]:sr-only"
                  value={HEX.test(stop.color) ? stop.color : "#000000"}
                  disabled={disabled}
                  onChange={(color) =>
                    set({
                      stops: stops.map((item, at) => (at === index ? { ...item, color } : item)),
                    })
                  }
                />
              </td>
              <td className="py-1 text-right">
                <Button
                  variant="ghost"
                  aria-label={`Remove stop ${index + 1}`}
                  disabled={disabled || stops.length <= 1}
                  onClick={() => set({ stops: stops.filter((_, at) => at !== index) })}
                >
                  <LuTrash2 className="size-4" aria-hidden />
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <Button onClick={addStop} disabled={disabled}>
        <LuPlus className="size-4" aria-hidden />
        Add stop
      </Button>

      <label className="flex items-center gap-2 text-sm text-neutral-800">
        <input
          type="checkbox"
          className="accent-primary-600"
          checked={model.nodataTransparent}
          disabled={disabled || !context.encoding}
          onChange={(event) => set({ nodataTransparent: event.target.checked })}
        />
        Nodata transparent
      </label>
    </fieldset>
  );
}

function Legend({ model, context }: { model: ReliefModel; context: ReliefContext }) {
  return (
    <div>
      <div
        role="img"
        aria-label={`Legend from ${formatNumber(context.min)} to ${formatNumber(context.max)}`}
        data-testid="relief-legend"
        className="h-4 rounded border border-neutral-200"
        style={{ background: legendGradient(model, context) }}
      />
      <div className="mt-1 flex justify-between text-xs text-neutral-600 tabular-nums">
        <span>{formatNumber(context.min)}</span>
        <span>{formatNumber(context.max)}</span>
      </div>
    </div>
  );
}

/** A number typed freely; it is applied on Enter or when leaving the field. */
function NumberInput({
  label,
  value,
  onCommit,
}: {
  label: string;
  value: number;
  onCommit: (value: number) => void;
}) {
  const [text, setText] = useState<string | null>(null);
  const shown = text ?? String(value);
  const parsed = Number(shown);
  const invalid = text !== null && (shown.trim() === "" || !Number.isFinite(parsed));
  const commit = () => {
    if (text !== null && !invalid && parsed !== value) onCommit(parsed);
    setText(null);
  };
  return (
    <input
      type="text"
      inputMode="decimal"
      aria-label={label}
      aria-invalid={invalid || undefined}
      value={shown}
      onChange={(event) => setText(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          commit();
        }
      }}
      className={
        "w-32 rounded-md border bg-surface px-2 py-1.5 font-mono text-sm tabular-nums " +
        (invalid ? "border-red-500" : "border-neutral-300")
      }
    />
  );
}

function HillshadeSection({
  spec,
  disabled,
  onChange,
}: {
  spec: StyleSpec;
  disabled: boolean;
  onChange: (spec: StyleSpec) => void;
}) {
  const paint = hillshadePaint(spec);
  const on = paint !== null;
  const number = (property: HillshadeProperty) => {
    const value = paint?.[property];
    return {
      fixed: value !== undefined && typeof value !== "number",
      value: typeof value === "number" ? value : (HILLSHADE_DEFAULTS[property] as number),
    };
  };
  const color = (property: HillshadeProperty) => {
    const value = paint?.[property];
    return typeof value === "string" && HEX.test(value)
      ? value
      : (HILLSHADE_DEFAULTS[property] as string);
  };
  const set = (property: HillshadeProperty, value: number | string) =>
    onChange(setHillshadePaint(spec, property, value));
  const direction = number("hillshade-illumination-direction");
  const exaggeration = number("hillshade-exaggeration");

  return (
    <fieldset
      disabled={disabled}
      className="min-w-0 space-y-4 rounded-lg border border-neutral-200 bg-surface p-4"
    >
      <legend className="sr-only">Hillshade</legend>
      <label className="flex items-center gap-2 text-sm font-semibold text-neutral-900">
        <input
          type="checkbox"
          className="accent-primary-600"
          checked={on}
          onChange={(event) => onChange(setHillshade(spec, event.target.checked))}
        />
        Hillshade
      </label>
      {on && (
        <>
          <Range
            label="Light from"
            min={0}
            max={359}
            step={1}
            value={direction.value}
            fixed={direction.fixed}
            format={(value) => `${Math.round(value)}°`}
            onChange={(value) => set("hillshade-illumination-direction", value)}
          />
          <Range
            label="Exaggeration"
            min={0}
            max={1}
            step={0.05}
            value={exaggeration.value}
            fixed={exaggeration.fixed}
            format={(value) => `${Math.round(value * 100)} %`}
            onChange={(value) => set("hillshade-exaggeration", value)}
          />
          <div className="grid gap-4 sm:grid-cols-2">
            <ColorField
              label="Shadow colour"
              value={color("hillshade-shadow-color")}
              disabled={disabled}
              onChange={(value) => set("hillshade-shadow-color", value)}
            />
            <ColorField
              label="Highlight colour"
              value={color("hillshade-highlight-color")}
              disabled={disabled}
              onChange={(value) => set("hillshade-highlight-color", value)}
            />
          </div>
        </>
      )}
    </fieldset>
  );
}

function Range({
  label,
  min,
  max,
  step,
  value,
  fixed,
  format,
  onChange,
}: {
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  /** Set by an expression: shown, not editable here. */
  fixed: boolean;
  format: (value: number) => string;
  onChange: (value: number) => void;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between">
        <label htmlFor={id} className="text-sm font-medium text-neutral-800">
          {label}
        </label>
        <output htmlFor={id} className="text-xs text-neutral-600 tabular-nums">
          {fixed ? "expression" : format(value)}
        </output>
      </div>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={fixed || undefined}
        aria-valuetext={format(value)}
        onChange={(event) => onChange(Number(event.target.value))}
        className="accent-primary-600"
      />
    </div>
  );
}
