/**
 * The visual controls of a data raster's style (D-104): the colour-relief
 * ramp (presets, stops, continuous or classes, nodata) with its legend, and
 * the hillshade. Stateless: the model is read from the spec on each render
 * and every change writes a new spec (relief.ts).
 */
import { useState } from "react";
import { LuPlus, LuTrash2 } from "react-icons/lu";
import type { StyleSpec } from "../api/types.ts";
import {
  Alert,
  Button,
  Checkbox,
  ColorField,
  Fieldset,
  IconButton,
  Input,
  Radio,
  RadioGroup,
  SEGMENTS,
  SelectField,
  Slider,
} from "../ui/index.tsx";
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
    <Fieldset
      disabled={disabled}
      legend="Colour relief"
      legendClassName="sr-only"
      className="min-w-0 space-y-4 rounded-lg border border-neutral-200 bg-surface p-4"
    >
      <h3 className="text-sm font-semibold text-neutral-900">Colour relief</h3>
      <div className="flex flex-wrap items-end gap-4">
        <SelectField
          label="Ramp"
          className="w-56"
          value=""
          disabled={disabled}
          onValueChange={(next) => {
            const preset = RAMP_PRESETS.find((item) => item.id === next);
            if (preset) {
              set({ stops: presetStops(preset.colors, model.mode, context.min, context.max) });
            }
          }}
          options={[
            { value: "", label: "Apply a ramp…" },
            ...RAMP_PRESETS.map((preset) => ({ value: preset.id, label: preset.label })),
          ]}
        />
        <RadioGroup
          aria-label="Colouring"
          value={model.mode}
          disabled={disabled}
          onValueChange={(mode) => set({ mode })}
          className={SEGMENTS}
        >
          <Radio variant="segment" value="continuous" label="Continuous" />
          <Radio variant="segment" value="classes" label="Classes" />
        </RadioGroup>
        <SelectField
          label="Pixels"
          className="w-44"
          value={reliefResampling(spec)}
          disabled={disabled}
          onValueChange={(next) => onChange(setReliefResampling(spec, next))}
          options={[
            { value: "nearest", label: "Sharp (nearest)" },
            { value: "linear", label: "Smooth (linear)" },
          ]}
        />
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
                <IconButton
                  label={`Remove stop ${index + 1}`}
                  disabled={disabled || stops.length <= 1}
                  onClick={() => set({ stops: stops.filter((_, at) => at !== index) })}
                >
                  <LuTrash2 className="size-4" aria-hidden />
                </IconButton>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <Button onClick={addStop} disabled={disabled}>
        <LuPlus className="size-4" aria-hidden />
        Add stop
      </Button>

      <Checkbox
        label="Nodata transparent"
        checked={model.nodataTransparent}
        disabled={disabled || !context.encoding}
        onCheckedChange={(checked) => set({ nodataTransparent: checked })}
      />
    </Fieldset>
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
    <Input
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
      className="w-32 px-2 font-mono tabular-nums"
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
    <Fieldset
      disabled={disabled}
      legend="Hillshade"
      legendClassName="sr-only"
      className="min-w-0 space-y-4 rounded-lg border border-neutral-200 bg-surface p-4"
    >
      <Checkbox
        label={<span className="font-semibold text-neutral-900">Hillshade</span>}
        checked={on}
        disabled={disabled}
        onCheckedChange={(checked) => onChange(setHillshade(spec, checked))}
      />
      {on && (
        <>
          <Range
            label="Light from"
            min={0}
            max={359}
            step={1}
            value={direction.value}
            fixed={direction.fixed}
            disabled={disabled}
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
            disabled={disabled}
            format={(value) => `${Math.round(value * 100)} %`}
            onChange={(value) => set("hillshade-exaggeration", value)}
          />
          <div className="grid gap-4 @sm:grid-cols-2">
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
    </Fieldset>
  );
}

function Range({
  label,
  min,
  max,
  step,
  value,
  fixed,
  disabled,
  format,
  onChange,
}: {
  label: string;
  disabled: boolean;
  min: number;
  max: number;
  step: number;
  value: number;
  /** Set by an expression: shown, not editable here. */
  fixed: boolean;
  format: (value: number) => string;
  onChange: (value: number) => void;
}) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between">
        <span aria-hidden className="text-sm font-medium text-neutral-800">
          {label}
        </span>
        <output className="text-xs text-neutral-600 tabular-nums">
          {fixed ? "expression" : format(value)}
        </output>
      </div>
      <Slider
        aria-label={label}
        valueText={format}
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={fixed || disabled}
        onValueChange={onChange}
      />
    </div>
  );
}
