/**
 * The visual style form: simple, categorized or graduated colours, the shape's
 * appearance, labels, and an icon for points. It edits the model only; the
 * layers are written from it (model.ts).
 */
import { type ReactNode, useId, useState } from "react";
import { LuRefreshCw } from "react-icons/lu";
import useSWR from "swr";
import { ApiError, api } from "../api/client.ts";
import type { AttributeStats, Layer, SpriteSet } from "../api/types.ts";
import { SpriteIcon, useSpriteIndex } from "../assets/sprite.tsx";
import { cx, SelectField } from "../layers/shared.tsx";
import { Alert, Button, ColorField, Spinner, TextField } from "../ui/index.tsx";
import {
  categoryColor,
  classColors,
  isRampName,
  RAMP_LABELS,
  RAMPS,
  type RampName,
} from "./colors.ts";
import {
  type BreakMethod,
  type CategorizedSettings,
  categoriesFromValues,
  defaultLabel,
  type EditorModel,
  type GeometryFamily,
  type GraduatedSettings,
  isNumericType,
  usesIcon,
} from "./model.ts";

/** At most this many categories get their own colour; the rest are "other". */
export const MAX_CATEGORIES = 12;

const toMessage = (error: unknown) =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

function statsUrl(layerId: string, attribute: string, classes = 5) {
  return `/api/layers/${layerId}/attributes/${encodeURIComponent(attribute)}/stats?classes=${classes}`;
}

export function VisualEditor({
  layer,
  family,
  model,
  fonts,
  disabled,
  onChange,
  sourceLayers,
}: {
  layer: Layer;
  /** A remote vector layer's source layers: the style reads one of them (D-095). */
  sourceLayers?: string[] | undefined;
  family: GeometryFamily;
  model: EditorModel;
  fonts: string[];
  disabled: boolean;
  /** Called with an update of the latest model, so answers that arrive later do not undo edits. */
  onChange: (update: (model: EditorModel) => EditorModel) => void;
}) {
  const set = (change: Partial<EditorModel>) => onChange((current) => ({ ...current, ...change }));
  const attributes = layer.attributes;
  const numeric = attributes.filter((attribute) => isNumericType(attribute.type));

  return (
    <fieldset disabled={disabled} className="min-w-0 space-y-4">
      <legend className="sr-only">Visual style</legend>
      {sourceLayers !== undefined && (
        <Section title="Source layer">
          <SelectField
            label="Source layer"
            description="The layer inside the remote tiles that this style draws."
            {...(sourceLayers.length === 0 ? { placeholder: "No source layers known" } : {})}
            options={[
              ...sourceLayers.map((name) => ({ value: name, label: name })),
              // A stored name no longer listed stays selectable.
              ...(model.sourceLayer && !sourceLayers.includes(model.sourceLayer)
                ? [{ value: model.sourceLayer, label: `${model.sourceLayer} (not listed)` }]
                : []),
            ]}
            value={model.sourceLayer ?? ""}
            onChange={(event) => set({ sourceLayer: event.target.value || null })}
          />
        </Section>
      )}
      <Section title="Colour by">
        <div role="radiogroup" aria-label="Colour by" className="grid gap-2 sm:grid-cols-3">
          <KindOption
            checked={model.kind === "simple"}
            label="One colour"
            help="Every feature alike."
            onSelect={() => set({ kind: "simple" })}
          />
          <KindOption
            checked={model.kind === "categorized"}
            label="Categories"
            help="A colour per value of an attribute."
            disabled={attributes.length === 0}
            onSelect={() => set({ kind: "categorized" })}
          />
          <KindOption
            checked={model.kind === "graduated"}
            label="Classes"
            help={
              numeric.length === 0 ? "Needs a numeric attribute." : "Colour ramp over a number."
            }
            disabled={numeric.length === 0}
            onSelect={() => set({ kind: "graduated" })}
          />
        </div>
        {model.kind === "categorized" && (
          <CategorizedEditor
            layer={layer}
            settings={model.categorized}
            onChange={(categorized) => set({ categorized })}
          />
        )}
        {model.kind === "graduated" && (
          <GraduatedEditor
            layer={layer}
            settings={model.graduated}
            onChange={(graduated) => set({ graduated })}
          />
        )}
      </Section>

      <Section title="Appearance">
        <Appearance family={family} model={model} set={set} />
      </Section>

      {(family === "point" || family === "geometry") && (
        <Section title="Icon">
          <IconEditor model={model} set={set} />
        </Section>
      )}

      <Section title="Labels">
        <LabelEditor layer={layer} model={model} fonts={fonts} set={set} />
      </Section>
    </fieldset>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section
      aria-labelledby={id}
      className="space-y-3 rounded-lg border border-neutral-200 bg-surface p-4"
    >
      <h3 id={id} className="text-sm font-semibold text-neutral-900">
        {title}
      </h3>
      {children}
    </section>
  );
}

function KindOption({
  checked,
  label,
  help,
  disabled,
  onSelect,
}: {
  checked: boolean;
  label: string;
  help: string;
  disabled?: boolean;
  onSelect: () => void;
}) {
  return (
    <label
      className={cx(
        "flex cursor-pointer items-start gap-2 rounded-md border p-2.5",
        checked ? "border-primary-600 bg-primary-50/50" : "border-neutral-200",
        disabled && "cursor-not-allowed opacity-60",
      )}
    >
      <input
        type="radio"
        name="style-kind"
        checked={checked}
        disabled={disabled}
        onChange={onSelect}
        className="mt-0.5 accent-primary-600"
      />
      <span>
        <span className="block text-sm font-medium text-neutral-900">{label}</span>
        <span className="block text-xs text-neutral-600">{help}</span>
      </span>
    </label>
  );
}

/** A number input that keeps what is typed and reports only valid numbers in range. */
function NumberField({
  label,
  value,
  min,
  max,
  step,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
}) {
  const [text, setText] = useState<string | null>(null);
  const shown = text ?? String(value);
  const number = Number(shown);
  const invalid = shown.trim() === "" || !Number.isFinite(number) || number < min || number > max;
  return (
    <TextField
      label={label}
      type="number"
      min={min}
      max={max}
      step={step}
      value={shown}
      error={text !== null && invalid ? `Between ${min} and ${max}.` : undefined}
      onChange={(event) => {
        const next = event.target.value;
        setText(next);
        const parsed = Number(next);
        if (next.trim() !== "" && Number.isFinite(parsed) && parsed >= min && parsed <= max)
          onChange(parsed);
      }}
      onBlur={() => setText(null)}
    />
  );
}

const COLOR_LABEL: Record<GeometryFamily, string> = {
  point: "Circle colour",
  line: "Line colour",
  polygon: "Fill colour",
  geometry: "Colour",
};

function Appearance({
  family,
  model,
  set,
}: {
  family: GeometryFamily;
  model: EditorModel;
  set: (change: Partial<EditorModel>) => void;
}) {
  const hasPolygons = family === "polygon" || family === "geometry";
  const hasLines = family === "line" || family === "geometry";
  const hasPoints = family === "point" || family === "geometry";
  const iconOnly = family === "point" && usesIcon(model);
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      {model.kind === "simple" && !iconOnly && (
        <ColorField
          label={COLOR_LABEL[family]}
          value={model.color}
          onChange={(color) => set({ color })}
        />
      )}
      <NumberField
        label="Opacity (0 to 1)"
        value={model.opacity}
        min={0}
        max={1}
        step={0.05}
        onChange={(opacity) => set({ opacity })}
      />
      {hasLines && (
        <NumberField
          label="Line width (px)"
          value={model.lineWidth}
          min={0}
          max={50}
          step={0.5}
          onChange={(lineWidth) => set({ lineWidth })}
        />
      )}
      {hasPoints && !iconOnly && (
        <NumberField
          label="Circle radius (px)"
          value={model.radius}
          min={0}
          max={50}
          step={0.5}
          onChange={(radius) => set({ radius })}
        />
      )}
      {(hasPolygons || (hasPoints && !iconOnly)) && (
        <>
          <ColorField
            label={hasPolygons ? "Outline colour" : "Circle outline colour"}
            value={model.strokeColor}
            onChange={(strokeColor) => set({ strokeColor })}
          />
          <NumberField
            label={hasPolygons ? "Outline width (px)" : "Circle outline width (px)"}
            value={model.strokeWidth}
            min={0}
            max={20}
            step={0.5}
            onChange={(strokeWidth) => set({ strokeWidth })}
          />
        </>
      )}
    </div>
  );
}

/** Loads stats for an attribute on demand; returns the loader and its state. */
function useStatsLoader(layerId: string) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function load(attribute: string, classes?: number): Promise<AttributeStats | null> {
    setLoading(true);
    setError(null);
    try {
      return await api<AttributeStats>(statsUrl(layerId, attribute, classes));
    } catch (caught) {
      setError(toMessage(caught));
      return null;
    } finally {
      setLoading(false);
    }
  }
  return { load, loading, error };
}

function CategorizedEditor({
  layer,
  settings,
  onChange,
}: {
  layer: Layer;
  settings: CategorizedSettings | null;
  onChange: (settings: CategorizedSettings) => void;
}) {
  const { load, loading, error } = useStatsLoader(layer.id);
  const [more, setMore] = useState<number | null>(null);

  async function choose(attribute: string) {
    const base: CategorizedSettings = {
      attribute,
      categories: [],
      otherColor: settings?.otherColor ?? "#9ca3af",
    };
    onChange(base);
    if (!attribute) return;
    const stats = await load(attribute);
    if (!stats) return;
    const categories = categoriesFromValues(stats.values, categoryColor, MAX_CATEGORIES);
    const distinct = stats.values.filter((value) => value.value !== null).length;
    setMore(Math.max(0, distinct - categories.length));
    onChange({ ...base, categories });
  }

  return (
    <div className="space-y-3">
      <div className="flex items-end gap-2">
        <SelectField
          className="flex-1"
          label="Attribute"
          value={settings?.attribute ?? ""}
          placeholder="Choose an attribute"
          options={layer.attributes.map((attribute) => ({
            value: attribute.name,
            label: `${attribute.name} (${attribute.type})`,
          }))}
          onChange={(event) => void choose(event.target.value)}
        />
        {settings?.attribute && (
          <Button onClick={() => void choose(settings.attribute)} busy={loading}>
            {!loading && <LuRefreshCw className="size-4" aria-hidden />}
            Reload values
          </Button>
        )}
      </div>
      {loading && <Spinner className="size-4 text-neutral-500" label="Loading values" />}
      {error && <Alert>{error}</Alert>}
      {settings?.attribute && !loading && (
        <>
          {settings.categories.length === 0 ? (
            <p className="text-sm text-neutral-500">
              No values: every feature gets the other colour.
            </p>
          ) : (
            <ul aria-label="Categories" className="grid gap-3 sm:grid-cols-2">
              {settings.categories.map((category, index) => (
                <li key={String(category.value)}>
                  <ColorField
                    label={`“${String(category.value)}”`}
                    value={category.color}
                    onChange={(color) =>
                      onChange({
                        ...settings,
                        categories: settings.categories.map((item, at) =>
                          at === index ? { ...item, color } : item,
                        ),
                      })
                    }
                  />
                </li>
              ))}
            </ul>
          )}
          {more !== null && more > 0 && (
            <p className="text-xs text-neutral-500">
              {more} more value{more === 1 ? "" : "s"} {more === 1 ? "is" : "are"} drawn in the
              other colour.
            </p>
          )}
          <ColorField
            label="Other values"
            value={settings.otherColor}
            onChange={(otherColor) => onChange({ ...settings, otherColor })}
          />
        </>
      )}
    </div>
  );
}

const METHODS: { value: BreakMethod; label: string }[] = [
  { value: "equalInterval", label: "Equal interval" },
  { value: "quantile", label: "Quantile (equal count)" },
];

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toPrecision(4).replace(/\.?0+$/, "");
}

function GraduatedEditor({
  layer,
  settings,
  onChange,
}: {
  layer: Layer;
  settings: GraduatedSettings | null;
  onChange: (settings: GraduatedSettings) => void;
}) {
  const { load, loading, error } = useStatsLoader(layer.id);
  const numeric = layer.attributes.filter((attribute) => isNumericType(attribute.type));
  const current: GraduatedSettings = settings ?? {
    attribute: "",
    method: "quantile",
    classes: 5,
    ramp: "blues",
    breaks: [],
    colors: classColors("blues", 5),
    noDataColor: "#d1d5db",
  };
  const [range, setRange] = useState<{ min: number; max: number } | null>(null);

  async function reclassify(next: GraduatedSettings) {
    onChange({ ...next, colors: classColors(next.ramp, next.classes) });
    if (!next.attribute) return;
    const stats = await load(next.attribute, next.classes);
    if (!stats?.numeric) return;
    setRange({ min: stats.numeric.min, max: stats.numeric.max });
    onChange({
      ...next,
      breaks: stats.numeric.breaks[next.method],
      colors: classColors(next.ramp, next.classes),
    });
  }

  const limits = [range?.min, ...current.breaks, range?.max];

  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <SelectField
          label="Attribute"
          value={current.attribute}
          placeholder="Choose a numeric attribute"
          options={numeric.map((attribute) => ({
            value: attribute.name,
            label: `${attribute.name} (${attribute.type})`,
          }))}
          onChange={(event) => void reclassify({ ...current, attribute: event.target.value })}
        />
        <SelectField
          label="Method"
          value={current.method}
          options={METHODS}
          onChange={(event) =>
            void reclassify({ ...current, method: event.target.value as BreakMethod })
          }
        />
        <SelectField
          label="Classes"
          value={String(current.classes)}
          options={Array.from({ length: 9 }, (_, index) => ({
            value: String(index + 2),
            label: String(index + 2),
          }))}
          onChange={(event) => void reclassify({ ...current, classes: Number(event.target.value) })}
        />
        <SelectField
          label="Colour ramp"
          value={current.ramp}
          options={(Object.keys(RAMPS) as RampName[]).map((ramp) => ({
            value: ramp,
            label: RAMP_LABELS[ramp],
          }))}
          onChange={(event) => {
            const ramp = isRampName(event.target.value) ? event.target.value : "blues";
            onChange({ ...current, ramp, colors: classColors(ramp, current.classes) });
          }}
        />
      </div>
      {loading && <Spinner className="size-4 text-neutral-500" label="Loading classes" />}
      {error && <Alert>{error}</Alert>}
      {current.attribute && !loading && (
        <ol aria-label="Classes" className="space-y-1 text-sm">
          {current.colors.map((color, index) => {
            const from = limits[index];
            const to = limits[index + 1];
            const text =
              index === 0
                ? to === undefined
                  ? "all values"
                  : `below ${formatNumber(to)}`
                : to === undefined || index === current.colors.length - 1
                  ? `${from === undefined ? "" : formatNumber(from)} and above`
                  : `${from === undefined ? "?" : formatNumber(from)} to ${formatNumber(to)}`;
            return (
              <li key={text} className="flex items-center gap-2">
                <span
                  aria-hidden
                  className="inline-block size-4 rounded border border-neutral-300"
                  style={{ backgroundColor: color }}
                />
                <span className="font-mono text-xs text-neutral-500">{color}</span>
                <span className="text-neutral-800">{text}</span>
              </li>
            );
          })}
        </ol>
      )}
      {current.attribute && (
        <ColorField
          label="No value"
          value={current.noDataColor}
          onChange={(noDataColor) => onChange({ ...current, noDataColor })}
        />
      )}
    </div>
  );
}

function LabelEditor({
  layer,
  model,
  fonts,
  set,
}: {
  layer: Layer;
  model: EditorModel;
  fonts: string[];
  set: (change: Partial<EditorModel>) => void;
}) {
  const label = model.label;
  const fontOptions = [...new Set([...(label ? [label.font] : []), ...fonts])];
  return (
    <div className="space-y-3">
      <label className="flex items-center gap-2 text-sm text-neutral-800">
        <input
          type="checkbox"
          className="accent-primary-600"
          checked={label !== null}
          disabled={layer.attributes.length === 0}
          onChange={(event) =>
            set({
              label: event.target.checked
                ? defaultLabel(layer.attributes[0]?.name ?? "", fonts)
                : null,
            })
          }
        />
        Show labels
      </label>
      {layer.attributes.length === 0 && (
        <p className="text-xs text-neutral-500">The layer has no attributes to label with.</p>
      )}
      {label && (
        <div className="grid gap-4 sm:grid-cols-2">
          <SelectField
            label="Label attribute"
            value={label.attribute}
            options={layer.attributes.map((attribute) => ({
              value: attribute.name,
              label: attribute.name,
            }))}
            onChange={(event) => set({ label: { ...label, attribute: event.target.value } })}
          />
          <SelectField
            label="Font"
            value={label.font}
            options={fontOptions.map((font) => ({ value: font, label: font }))}
            onChange={(event) => set({ label: { ...label, font: event.target.value } })}
          />
          <NumberField
            label="Text size (px)"
            value={label.size}
            min={6}
            max={48}
            step={1}
            onChange={(size) => set({ label: { ...label, size } })}
          />
          <ColorField
            label="Text colour"
            value={label.color}
            onChange={(color) => set({ label: { ...label, color } })}
          />
          <ColorField
            label="Halo colour"
            value={label.haloColor}
            onChange={(haloColor) => set({ label: { ...label, haloColor } })}
          />
          <NumberField
            label="Halo width (px)"
            value={label.haloWidth}
            min={0}
            max={10}
            step={0.5}
            onChange={(haloWidth) => set({ label: { ...label, haloWidth } })}
          />
        </div>
      )}
    </div>
  );
}

function IconEditor({
  model,
  set,
}: {
  model: EditorModel;
  set: (change: Partial<EditorModel>) => void;
}) {
  const icon = model.icon;
  const { data, error, isLoading } = useSWR<{ spriteSets: SpriteSet[] }, ApiError>(
    icon ? "/api/sprite-sets" : null,
  );
  const sets = data?.spriteSets ?? [];
  const chosenSet = icon ? sets.find((spriteSet) => spriteSet.slug === icon.set) : undefined;
  const { data: index } = useSpriteIndex(chosenSet?.spriteUrl ?? null);

  if (model.kind !== "simple") {
    return (
      <p className="text-sm text-neutral-500">
        Icons are for one-colour styles; categories and classes draw circles.
      </p>
    );
  }

  return (
    <div className="space-y-3">
      <label className="flex items-center gap-2 text-sm text-neutral-800">
        <input
          type="checkbox"
          className="accent-primary-600"
          checked={icon !== null}
          onChange={(event) =>
            set({ icon: event.target.checked ? { set: "default", name: "", size: 1 } : null })
          }
        />
        Draw points with an icon
      </label>
      {icon && (
        <>
          {isLoading && <Spinner className="size-4 text-neutral-500" label="Loading icons" />}
          {error && <Alert>{error.message}</Alert>}
          {data && (
            <div className="grid gap-4 sm:grid-cols-2">
              <SelectField
                label="Sprite set"
                value={icon.set}
                options={sets.map((spriteSet) => ({
                  value: spriteSet.slug,
                  label: `${spriteSet.name}${spriteSet.built ? "" : " (not built)"}`,
                }))}
                onChange={(event) => set({ icon: { ...icon, set: event.target.value, name: "" } })}
              />
              <NumberField
                label="Icon size (× its own size)"
                value={icon.size}
                min={0.1}
                max={5}
                step={0.1}
                onChange={(size) => set({ icon: { ...icon, size } })}
              />
            </div>
          )}
          {chosenSet && chosenSet.icons.length === 0 && (
            <p className="text-sm text-neutral-500">
              This set has no icons yet. Upload some under Assets › Icons.
            </p>
          )}
          {chosenSet && chosenSet.icons.length > 0 && (
            <div role="radiogroup" aria-label="Icon" className="flex flex-wrap gap-2">
              {chosenSet.icons.map((item) => {
                const checked = item.name === icon.name;
                return (
                  <label
                    key={item.id}
                    title={item.name}
                    className={cx(
                      "flex w-24 cursor-pointer flex-col items-center gap-1 rounded-md border p-2 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-primary-600",
                      checked ? "border-primary-600 bg-primary-50/50" : "border-neutral-200",
                    )}
                  >
                    <input
                      type="radio"
                      name="style-icon"
                      value={item.name}
                      checked={checked}
                      onChange={() => set({ icon: { ...icon, name: item.name } })}
                      className="sr-only"
                    />
                    <SpriteIcon spriteUrl={chosenSet.spriteUrl} index={index} name={item.name} />
                    <span className="w-full truncate text-center font-mono text-xs">
                      {item.name}
                    </span>
                  </label>
                );
              })}
            </div>
          )}
          {data && !chosenSet && (
            <Alert>The sprite set “{icon.set}” does not exist any more. Choose another set.</Alert>
          )}
          {icon.name === "" && chosenSet && chosenSet.icons.length > 0 && (
            <p className="text-xs text-amber-800">
              Choose an icon; until then points are drawn as circles.
            </p>
          )}
        </>
      )}
    </div>
  );
}
