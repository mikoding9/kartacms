/**
 * The style editor for raster layers (D-095): controls for the paint of the
 * style's raster layer (opacity, brightness, contrast, saturation, hue and
 * resampling) and the JSON, with the same live preview as vector styles.
 * Raster styles have no visual model: the controls edit the layer itself.
 * A data raster (`dem`, D-104) gets the colour-relief and hillshade controls
 * instead, and the preview reads the value under the cursor.
 */
import type { Map as MapLibreMap } from "maplibre-gl";
import { lazy, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { LuSlidersHorizontal } from "react-icons/lu";
import { ApiError } from "../api/client.ts";
import type { Layer, Style, StyleLayer, StyleSpec } from "../api/types.ts";
import { readLegendSettings } from "../legend/derive.ts";
import { useMapImages } from "../map/useMapImages.ts";
import { Alert, Fieldset, SelectField, Slider } from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { useUnsavedChangesGuard } from "../ui/useUnsavedChangesGuard.tsx";
import { EditorFrame } from "./EditorFrame.tsx";
import { LegendSection } from "./LegendSection.tsx";
import { LEGEND_KEY, withLegend } from "./legendSettings.ts";
import { ReliefControls } from "./ReliefControls.tsx";
import type { ReliefContext } from "./relief.ts";
import { JsonEditor, ModeSwitch } from "./StyleEditor.tsx";
import { useSavedStyle } from "./savedStyle.tsx";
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
  canManage,
  onSaved,
  onDirtyChange,
  dem,
  menu,
}: {
  layer: Layer;
  style: Style;
  canManage: boolean;
  /** The style's "⋯" menu, shown in the toolbar. */
  menu?: ReactNode;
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

  const parsed = useMemo(() => parseSpec(text), [text]);
  const spec = parsed.ok ? parsed.spec : null;
  const dirty = spec ? canonicalJson(spec) !== canonicalJson(saved.spec) : true;
  const { dialog: leaveDialog } = useUnsavedChangesGuard(dirty);
  const stored = useSavedStyle({
    style,
    saved,
    dirty,
    setSaved,
    show: (next) => {
      setSaved(next);
      setText(prettyJson(next.spec));
      setSaveError(null);
    },
    onSaved,
  });
  useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange]);

  // The preview: the draft's layers, or the last ones that parsed.
  const [preview, setPreview] = useState<StyleLayer[]>(saved.spec.layers);
  const previewKey = spec ? canonicalJson(spec.layers) : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: previewKey stands for spec's layers.
  useEffect(() => {
    if (spec) setPreview(spec.layers);
  }, [previewKey]);

  // The legend reads the draft's metadata at once, or the last that parsed.
  const lastSpec = useRef(saved.spec);
  if (spec) lastSpec.current = spec;
  const [map, setMap] = useState<MapLibreMap | null>(null);
  const getImage = useMapImages(map);

  function edit(next: StyleSpec) {
    setSaveError(null);
    setText(prettyJson(next));
  }

  async function save() {
    if (!spec) return;
    setSaving(true);
    setSaveError(null);
    try {
      const response = await stored.save(spec);
      setSaved(response.style);
      setText(prettyJson(response.style.spec));
      toast.success("Saved. Maps using this style pick it up within a minute.");
      onSaved(response.style);
    } catch (error) {
      if (stored.refuse(error)) return;
      // An invalid style is shown beside the editor, to be fixed; any other failure is a toast.
      if (error instanceof ApiError && error.code === "invalid_style") {
        setSaveError({ title: "The style is not valid", message: error.message });
      } else {
        toast.error(
          error instanceof ApiError ? error.message : "Something went wrong. Try again.",
          "The style could not be saved",
        );
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <EditorFrame
        modeSwitch={
          <ModeSwitch
            current={mode}
            onSelect={setMode}
            visualIcon={<LuSlidersHorizontal className="size-4" aria-hidden />}
          />
        }
        status={dirty ? "Unsaved changes." : undefined}
        save={
          canManage
            ? {
                onDiscard: () => {
                  // What the edits started from is not the saved style any more.
                  if (stored.changed) return stored.load();
                  setText(prettyJson(saved.spec));
                  setSaveError(null);
                },
                canDiscard: dirty,
                onSave: () => void save(),
                canSave: dirty && spec !== null && !stored.changed,
                saving: saving || stored.loading,
              }
            : undefined
        }
        menu={menu}
        map={
          <LayerMap
            slug={layer.slug}
            styleId={saved.id}
            previewLayers={preview}
            valueEncoding={dem?.encoding ?? undefined}
            onMapReady={setMap}
          />
        }
        mapNote={
          <>
            The preview shows unsaved changes; other clients see the saved style.
            {dem?.encoding && " Point at the map to read a value."}
          </>
        }
      >
        {stored.notice}
        {saveError && (
          <Alert title={saveError.title}>
            <p className="font-mono text-xs whitespace-pre-wrap">{saveError.message}</p>
          </Alert>
        )}
        <RasterStyleFields
          mode={mode}
          text={text}
          parsed={parsed}
          dem={dem}
          disabled={!canManage}
          onChange={(next) => {
            setSaveError(null);
            setText(next);
          }}
        />
        <LegendSection
          layers={preview}
          valueStep={dem?.encoding?.scale}
          settings={readLegendSettings(lastSpec.current.metadata?.[LEGEND_KEY])}
          getImage={getImage}
          disabled={!canManage || spec === null}
          note={canManage && spec === null ? "Fix the JSON to change the legend." : undefined}
          onChange={(settings) => spec && edit(withLegend(spec, settings))}
        />
      </EditorFrame>
      {leaveDialog}
    </>
  );
}

/** The controls of a raster layer's style, or its JSON. */
export function RasterStyleFields({
  mode,
  text,
  parsed,
  dem,
  disabled,
  onChange,
}: {
  mode: Mode;
  text: string;
  /** What `text` says. */
  parsed: ReturnType<typeof parseSpec>;
  dem?: ReliefContext | undefined;
  disabled: boolean;
  onChange: (text: string) => void;
}) {
  const spec = parsed.ok ? parsed.spec : null;
  const edit = (next: StyleSpec) => onChange(prettyJson(next));
  return mode === "visual" ? (
    !spec ? (
      <Alert tone="info">Fix the JSON to use the controls.</Alert>
    ) : dem ? (
      <ReliefControls spec={spec} context={dem} disabled={disabled} onChange={edit} />
    ) : rasterIndex(spec) === -1 ? (
      <Alert tone="info">This style has no raster layer. Add one in the JSON mode.</Alert>
    ) : (
      <RasterControls
        spec={spec}
        disabled={disabled}
        onChange={(property, value) => edit(setRasterPaint(spec, property, value))}
      />
    )
  ) : (
    <JsonEditor
      text={text}
      error={parsed.ok ? null : parsed.error}
      disabled={disabled}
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
            <span className="font-mono">{"{ layers, metadata? }"}</span>: MapLibre raster style
            layers without <span className="font-mono">source</span>. The server checks them when
            you save.
          </>
        )
      }
      onChange={onChange}
    />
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
    <Fieldset
      disabled={disabled}
      legend="Raster style"
      legendClassName="sr-only"
      className="min-w-0 space-y-4 rounded-lg border border-neutral-200 bg-surface p-4"
    >
      {RASTER_CONTROLS.map((control) => (
        <RasterSlider
          key={control.property}
          control={control}
          value={paint[control.property]}
          disabled={disabled}
          onChange={(value) => onChange(control.property, value)}
        />
      ))}
      <SelectField
        label="Resampling"
        className="w-48"
        value={resampling === "nearest" ? "nearest" : "linear"}
        disabled={disabled || (resampling !== undefined && typeof resampling !== "string")}
        onValueChange={(next) => onChange("raster-resampling", next)}
        options={[
          { value: "linear", label: "Smooth (linear)" },
          { value: "nearest", label: "Sharp pixels (nearest)" },
        ]}
      />
    </Fieldset>
  );
}

function RasterSlider({
  control,
  value,
  disabled,
  onChange,
}: {
  control: RasterControl;
  value: unknown;
  disabled: boolean;
  onChange: (value: number) => void;
}) {
  const expression = value !== undefined && typeof value !== "number";
  const number = typeof value === "number" ? value : control.initial;
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between">
        <span aria-hidden className="text-sm font-medium text-neutral-800">
          {control.label}
        </span>
        <output className="text-xs text-neutral-600 tabular-nums">
          {expression ? "expression" : control.format(number)}
        </output>
      </div>
      <Slider
        aria-label={control.label}
        valueText={control.format}
        min={control.min}
        max={control.max}
        step={control.step}
        value={number}
        disabled={disabled || expression}
        onValueChange={onChange}
      />
      {expression && (
        <p className="text-xs text-neutral-500">Set by an expression; edit it as JSON.</p>
      )}
    </div>
  );
}
