/**
 * The style editor for raster layers (D-095): controls for the paint of the
 * style's raster layer (opacity, brightness, contrast, saturation, hue and
 * resampling) and the JSON, with the same live preview as vector styles.
 * Raster styles have no visual model: the controls edit the layer itself.
 * A data raster (`dem`, D-104) gets the colour-relief and hillshade controls
 * instead, and the preview reads the value under the cursor.
 */
import { lazy, Suspense, useEffect, useId, useMemo, useState } from "react";
import { LuBraces, LuSlidersHorizontal } from "react-icons/lu";
import { ApiError, api } from "../api/client.ts";
import type { Layer, Style, StyleLayer, StyleSpec } from "../api/types.ts";
import { Alert, Button, Spinner } from "../ui/index.tsx";
import { useUnsavedChangesGuard } from "../ui/useUnsavedChangesGuard.tsx";
import { ReliefControls } from "./ReliefControls.tsx";
import type { ReliefContext } from "./relief.ts";
import { JsonEditor, ModeOption } from "./StyleEditor.tsx";
import { canonicalJson, parseSpec, prettyJson } from "./spec.ts";

const LayerMap = lazy(() =>
  import("../map/LayerMap.tsx").then((module) => ({ default: module.LayerMap })),
);

export interface RasterControl {
  property: string;
  label: string;
  min: number;
  max: number;
  step: number;
  /** MapLibre's default. */
  initial: number;
  format: (value: number) => string;
}

const percent = (value: number) => `${Math.round(value * 100)} %`;
const signed = (value: number) => `${value > 0 ? "+" : ""}${value.toFixed(2)}`;

export const RASTER_CONTROLS: RasterControl[] = [
  {
    property: "raster-opacity",
    label: "Opacity",
    min: 0,
    max: 1,
    step: 0.05,
    initial: 1,
    format: percent,
  },
  {
    property: "raster-brightness-min",
    label: "Brightness min",
    min: 0,
    max: 1,
    step: 0.05,
    initial: 0,
    format: percent,
  },
  {
    property: "raster-brightness-max",
    label: "Brightness max",
    min: 0,
    max: 1,
    step: 0.05,
    initial: 1,
    format: percent,
  },
  {
    property: "raster-contrast",
    label: "Contrast",
    min: -1,
    max: 1,
    step: 0.05,
    initial: 0,
    format: signed,
  },
  {
    property: "raster-saturation",
    label: "Saturation",
    min: -1,
    max: 1,
    step: 0.05,
    initial: 0,
    format: signed,
  },
  {
    property: "raster-hue-rotate",
    label: "Hue rotation",
    min: 0,
    max: 360,
    step: 1,
    initial: 0,
    format: (value) => `${Math.round(value)}°`,
  },
];

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The index of the style's first raster layer, or -1. */
export const rasterIndex = (spec: StyleSpec) =>
  spec.layers.findIndex((layer) => layer.type === "raster");

/** The raster layer's paint (empty when it has none). */
export function rasterPaint(spec: StyleSpec): Record<string, unknown> {
  const layer = spec.layers[rasterIndex(spec)];
  return layer && isObject(layer.paint) ? layer.paint : {};
}

/** The spec with one paint property of its raster layer set. Pure. */
export function setRasterPaint(spec: StyleSpec, property: string, value: unknown): StyleSpec {
  const index = rasterIndex(spec);
  const layer = spec.layers[index];
  if (!layer) return spec;
  const paint = { ...(isObject(layer.paint) ? layer.paint : {}), [property]: value };
  const layers = spec.layers.map((item, at) => (at === index ? { ...item, paint } : item));
  return { ...spec, layers };
}

type Mode = "visual" | "json";

export function RasterStyleEditor({
  layer,
  style,
  isAdmin,
  onSaved,
  onDirtyChange,
  dem,
}: {
  layer: Layer;
  style: Style;
  isAdmin: boolean;
  onSaved: (style: Style) => void;
  onDirtyChange?: (dirty: boolean) => void;
  /** A data raster: its range and encoding. */
  dem?: ReliefContext | undefined;
}) {
  const [saved, setSaved] = useState(style);
  const [mode, setMode] = useState<Mode>("visual");
  const [text, setText] = useState(() => prettyJson(style.spec));
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<{ title: string; message: string } | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);

  const parsed = useMemo(() => parseSpec(text), [text]);
  const spec = parsed.ok ? parsed.spec : null;
  const dirty = spec ? canonicalJson(spec) !== canonicalJson(saved.spec) : true;
  const { dialog: leaveDialog } = useUnsavedChangesGuard(dirty);
  useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange]);

  // The preview: the draft's layers, or the last ones that parsed.
  const [preview, setPreview] = useState<StyleLayer[]>(saved.spec.layers);
  const previewKey = spec ? canonicalJson(spec.layers) : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: previewKey stands for spec's layers.
  useEffect(() => {
    if (spec) setPreview(spec.layers);
  }, [previewKey]);

  function edit(next: StyleSpec) {
    setSavedNotice(false);
    setSaveError(null);
    setText(prettyJson(next));
  }

  async function save() {
    if (!spec) return;
    setSaving(true);
    setSaveError(null);
    try {
      const response = await api<{ style: Style }>(`/api/layers/${layer.id}/styles/${saved.id}`, {
        method: "PATCH",
        body: { spec },
      });
      setSaved(response.style);
      setText(prettyJson(response.style.spec));
      setSavedNotice(true);
      onSaved(response.style);
    } catch (error) {
      setSaveError({
        title:
          error instanceof ApiError && error.code === "invalid_style"
            ? "The style is not valid"
            : "The style could not be saved",
        message: error instanceof ApiError ? error.message : "Something went wrong. Try again.",
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <div className="order-2 min-w-0 space-y-4 xl:order-1">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <fieldset className="inline-flex rounded-md border border-neutral-300 bg-surface p-0.5">
            <legend className="sr-only">Editor mode</legend>
            <ModeOption
              mode="visual"
              current={mode}
              onSelect={setMode}
              icon={<LuSlidersHorizontal className="size-4" aria-hidden />}
              label="Visual"
            />
            <ModeOption
              mode="json"
              current={mode}
              onSelect={setMode}
              icon={<LuBraces className="size-4" aria-hidden />}
              label="JSON"
            />
          </fieldset>
          {isAdmin && (
            <div className="flex items-center gap-2">
              <Button
                onClick={() => {
                  setText(prettyJson(saved.spec));
                  setSaveError(null);
                }}
                disabled={!dirty || saving}
              >
                Discard
              </Button>
              <Button
                variant="primary"
                onClick={() => void save()}
                busy={saving}
                disabled={!dirty || spec === null}
              >
                Save style
              </Button>
            </div>
          )}
        </div>
        {saveError && (
          <Alert title={saveError.title}>
            <p className="font-mono text-xs whitespace-pre-wrap">{saveError.message}</p>
          </Alert>
        )}
        {savedNotice && !dirty && (
          <Alert tone="success">Saved. Maps using this style pick it up within a minute.</Alert>
        )}
        {dirty && (
          <p role="status" className="text-xs text-amber-800">
            Unsaved changes.
          </p>
        )}
        {mode === "visual" ? (
          !spec ? (
            <Alert tone="info">Fix the JSON to use the controls.</Alert>
          ) : dem ? (
            <ReliefControls spec={spec} context={dem} disabled={!isAdmin} onChange={edit} />
          ) : rasterIndex(spec) === -1 ? (
            <Alert tone="info">This style has no raster layer. Add one in the JSON mode.</Alert>
          ) : (
            <RasterControls
              spec={spec}
              disabled={!isAdmin}
              onChange={(property, value) => edit(setRasterPaint(spec, property, value))}
            />
          )
        ) : (
          <JsonEditor
            text={text}
            error={parsed.ok ? null : parsed.error}
            disabled={!isAdmin}
            visual={false}
            help={
              dem ? (
                <>
                  <span className="font-mono">{"{ layers, metadata? }"}</span>: MapLibre{" "}
                  <span className="font-mono">color-relief</span> and{" "}
                  <span className="font-mono">hillshade</span> layers without{" "}
                  <span className="font-mono">source</span>. The server checks them when you save.
                </>
              ) : (
                <>
                  <span className="font-mono">{"{ layers, metadata? }"}</span>: MapLibre raster
                  style layers without <span className="font-mono">source</span>. The server checks
                  them when you save.
                </>
              )
            }
            onChange={(next) => {
              setSavedNotice(false);
              setSaveError(null);
              setText(next);
            }}
          />
        )}
      </div>
      <div className="order-1 xl:order-2">
        <div className="h-80 overflow-hidden rounded-lg border border-neutral-200 bg-surface xl:sticky xl:top-0 xl:h-[32rem]">
          <Suspense
            fallback={
              <div className="flex h-full items-center justify-center">
                <Spinner label="Loading map" />
              </div>
            }
          >
            <LayerMap
              slug={layer.slug}
              styleId={saved.id}
              previewLayers={preview}
              valueEncoding={dem?.encoding ?? undefined}
            />
          </Suspense>
        </div>
        <p className="mt-2 text-xs text-neutral-500">
          The preview shows unsaved changes; other clients see the saved style.
          {dem?.encoding && " Point at the map to read a value."}
        </p>
      </div>
      {leaveDialog}
    </div>
  );
}

function RasterControls({
  spec,
  disabled,
  onChange,
}: {
  spec: StyleSpec;
  disabled: boolean;
  onChange: (property: string, value: unknown) => void;
}) {
  const paint = rasterPaint(spec);
  const resampling = paint["raster-resampling"];
  return (
    <fieldset
      disabled={disabled}
      className="min-w-0 space-y-4 rounded-lg border border-neutral-200 bg-surface p-4"
    >
      <legend className="sr-only">Raster style</legend>
      {RASTER_CONTROLS.map((control) => (
        <Slider
          key={control.property}
          control={control}
          value={paint[control.property]}
          onChange={(value) => onChange(control.property, value)}
        />
      ))}
      <div className="flex flex-col gap-1">
        <label htmlFor="raster-resampling" className="text-sm font-medium text-neutral-800">
          Resampling
        </label>
        <select
          id="raster-resampling"
          value={resampling === "nearest" ? "nearest" : "linear"}
          disabled={disabled || (resampling !== undefined && typeof resampling !== "string")}
          onChange={(event) => onChange("raster-resampling", event.target.value)}
          className="w-48 rounded-md border border-neutral-300 bg-surface px-3 py-1.5 text-sm"
        >
          <option value="linear">Smooth (linear)</option>
          <option value="nearest">Sharp pixels (nearest)</option>
        </select>
      </div>
    </fieldset>
  );
}

function Slider({
  control,
  value,
  onChange,
}: {
  control: RasterControl;
  value: unknown;
  onChange: (value: number) => void;
}) {
  const id = useId();
  const expression = value !== undefined && typeof value !== "number";
  const number = typeof value === "number" ? value : control.initial;
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between">
        <label htmlFor={id} className="text-sm font-medium text-neutral-800">
          {control.label}
        </label>
        <output htmlFor={id} className="text-xs text-neutral-600 tabular-nums">
          {expression ? "expression" : control.format(number)}
        </output>
      </div>
      <input
        id={id}
        type="range"
        min={control.min}
        max={control.max}
        step={control.step}
        value={number}
        disabled={expression || undefined}
        aria-valuetext={control.format(number)}
        onChange={(event) => onChange(Number(event.target.value))}
        className="accent-primary-600"
      />
      {expression && (
        <p className="text-xs text-neutral-500">Set by an expression; edit it as JSON.</p>
      )}
    </div>
  );
}
