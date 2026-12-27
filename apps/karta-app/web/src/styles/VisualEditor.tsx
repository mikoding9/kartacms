/**
 * The visual style form: simple, categorized or graduated colours, the shape's
 * appearance, labels, and an icon for points. It edits the model only; the
 * layers are written from it (model.ts).
 *
 * A style is a list of drawings (D-229) and the form edits one of them at a
 * time. With one plain drawing it shows that drawing's sections and "Add a
 * drawing"; the list (DrawingList.tsx) and the section "This drawing" come
 * with a second one. Each section below edits one part of a drawing: colours
 * (`Colour by`), `Appearance`, `Size`, `Icon`, `Labels`.
 */
import {
  createContext,
  Fragment,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { LuArrowUp, LuRefreshCw } from "react-icons/lu";
import useSWR from "swr";
import { ApiError, api } from "../api/client.ts";
import type { AttributeStats, Layer, SpriteSet } from "../api/types.ts";
import { SpriteIcon, useSpriteIndex } from "../assets/sprite.tsx";
import { fieldOption, fieldOptionWithType } from "../layers/fieldText.ts";
import { SelectField } from "../layers/shared.tsx";
import {
  Alert,
  Button,
  Checkbox,
  Collapsible,
  ColorField,
  Fieldset,
  NumberField as KitNumberField,
  Radio,
  RadioGroup,
  Spinner,
} from "../ui/index.tsx";
import {
  categoryColor,
  classColors,
  isRampName,
  RAMP_LABELS,
  RAMPS,
  type RampName,
} from "./colors.ts";
import {
  ADD_BUTTON,
  ADD_DRAWING_HELP,
  AddDrawingButton,
  DrawingList,
  DrawingSettings,
  NAME_BUTTON,
  NEW_DRAWING_HELP,
} from "./DrawingList.tsx";
import {
  addDrawing,
  type BreakMethod,
  type CategorizedSettings,
  categoriesFromValues,
  changeDrawing,
  DEFAULT_ZOOM,
  type Drawing,
  defaultLabel,
  drawingOf,
  duplicateDrawing,
  type EditorModel,
  type GeometryFamily,
  type GraduatedSettings,
  hasOwnPlace,
  isNumericType,
  moveDrawing,
  removeDrawing,
  type SizeSettings,
  shownName,
  usesIcon,
} from "./model.ts";

/** At most this many categories get their own colour; the rest are "other". */
export const MAX_CATEGORIES = 12;

const toMessage = (error: unknown) =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

/**
 * The editor's `disabled`, for every control inside it: Base UI controls are not
 * disabled by a surrounding fieldset, so each one is told (D-140).
 */
const EditorDisabled = createContext(false);

function statsUrl(layerId: string, attribute: string, classes = 5) {
  return `/api/layers/${layerId}/attributes/${encodeURIComponent(attribute)}/stats?classes=${classes}`;
}

const NONE: ReadonlySet<string> = new Set();

export function VisualEditor({
  layer,
  family,
  model,
  fonts,
  disabled,
  onChange,
  sourceLayers,
  hidden = NONE,
  onHide,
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
  /** The drawings hidden on the preview while working; never saved. */
  hidden?: ReadonlySet<string> | undefined;
  /** Absent where there is no preview to hide a drawing on. */
  onHide?: ((id: string, hide: boolean) => void) | undefined;
}) {
  // The drawing the form edits: the top one at first, and again once the chosen one is gone.
  // By id, so that it stays the same drawing when the order changes.
  const [chosen, setChosen] = useState<string | null>(() => model.drawings[0]?.id ?? null);
  const drawing = drawingOf(model, chosen);
  const { id } = drawing;
  // By id, so that an answer that arrives after another drawing was chosen changes the right one.
  const set = (change: Partial<Omit<Drawing, "id">>) =>
    onChange((current) => changeDrawing(current, id, change));
  const several = model.drawings.length > 1;
  const attributes = layer.attributes;
  const numeric = attributes.filter((attribute) => isNumericType(attribute.type));
  const canFilter =
    layer.kind === "vector" &&
    layer.sourceType !== "remote" &&
    attributes.some((attribute) => attribute.name !== layer.geometryColumn);

  // Where the focus goes once the list is drawn again: a drawing's button, or "Add a drawing".
  const root = useRef<HTMLDivElement>(null);
  const [focusOn, setFocusOn] = useState<{ id: string | null } | null>(null);
  useEffect(() => {
    if (!focusOn) return;
    const { id: target } = focusOn;
    const found =
      (target !== null &&
        root.current?.querySelector<HTMLElement>(`[${NAME_BUTTON}="${CSS.escape(target)}"]`)) ||
      root.current?.querySelector<HTMLElement>(`[${ADD_BUTTON}]`);
    found?.focus();
    setFocusOn(null);
  }, [focusOn]);

  /** Deletes a drawing. The focus was on its button, which is gone: it goes to the row that takes its place. */
  const remove = (gone: string) => {
    const at = model.drawings.findIndex((item) => item.id === gone);
    const next = model.drawings[at + 1] ?? model.drawings[at - 1];
    if (at < 0 || !next) return;
    onChange((current) => removeDrawing(current, gone));
    onHide?.(gone, false);
    // The one that was edited is gone: its neighbour is edited next.
    if (gone === id) setChosen(next.id);
    setFocusOn({ id: next.id });
  };

  /** Makes a change that gives a drawing to edit next, from the latest model. */
  const run = (change: (current: EditorModel) => { model: EditorModel; id: string | null }) => {
    const next = change(model);
    if (next.id === null) return;
    onChange((current) => change(current).model);
    setChosen(next.id);
    // An id that a deleted drawing had may still be hidden; a new drawing is seen.
    onHide?.(next.id, false);
  };

  return (
    <EditorDisabled.Provider value={disabled}>
      <div ref={root} className="space-y-4">
        {/* The whole style's, so above the list and the chosen drawing. */}
        {sourceLayers !== undefined && (
          <Section title="Source layer">
            <SelectField
              disabled={disabled}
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
              onChange={(event) => {
                const sourceLayer = event.target.value || null;
                onChange((current) => ({ ...current, sourceLayer }));
              }}
            />
          </Section>
        )}
        {/* Outside the fieldset: someone who can't change the style can still look at each drawing. */}
        {several && (
          <DrawingList
            model={model}
            chosen={id}
            hidden={hidden}
            fields={layer.sourceType === "remote" ? null : attributes}
            disabled={disabled}
            onChoose={setChosen}
            onAdd={() => run((current) => addDrawing(current, family))}
            onDuplicate={(source) => run((current) => duplicateDrawing(current, source))}
            onRemove={remove}
            onMove={(moved, to) => onChange((current) => moveDrawing(current, moved, to))}
            onHide={onHide}
          />
        )}
        {several && (
          // Stays in view while the form scrolls, so that it is always said whose settings these are.
          <div
            data-sticks=""
            className="sticky top-0 z-10 flex items-center gap-2 rounded-md border border-neutral-200 bg-surface px-3 py-1.5 shadow-sm"
          >
            <p className="min-w-0 flex-1 truncate text-sm text-neutral-700">
              Drawing: <span className="font-semibold text-neutral-900">{shownName(drawing)}</span>
            </p>
            <Button
              variant="ghost"
              className="shrink-0 px-2 py-1"
              onClick={() => {
                const button = root.current?.querySelector<HTMLElement>(
                  `[${NAME_BUTTON}="${CSS.escape(id)}"]`,
                );
                button?.closest("section")?.scrollIntoView({ block: "start" });
                button?.focus({ preventScroll: true });
              }}
            >
              <LuArrowUp className="size-4" aria-hidden />
              To the list
            </Button>
          </div>
        )}
        <Fieldset
          disabled={disabled}
          legend="Visual style"
          legendClassName="sr-only"
          className="min-w-0 space-y-4"
        >
          {/* Each drawing has its own form: what was typed for one is not shown for another. */}
          <Fragment key={id}>
            {several ? (
              <Section title="This drawing">
                <DrawingSettings
                  layer={layer}
                  drawing={drawing}
                  several
                  canFilter={canFilter}
                  disabled={disabled}
                  set={set}
                />
              </Section>
            ) : (
              // One drawing: the same settings, folded away until one of them is used.
              <div className="rounded-lg border border-neutral-200 bg-surface p-4">
                <Collapsible
                  summary="Which features, and from which zoom"
                  // Someone who can't change the style can't open it either, inside the disabled fieldset.
                  defaultOpen={hasOwnPlace(drawing) || disabled}
                  triggerClassName="text-sm font-semibold text-neutral-900"
                >
                  <div className="pt-1">
                    <DrawingSettings
                      layer={layer}
                      drawing={drawing}
                      several={false}
                      canFilter={canFilter}
                      disabled={disabled}
                      set={set}
                    />
                  </div>
                </Collapsible>
              </div>
            )}
            {/* Other marks (raised polygons, a heat map) get their sections here, by `drawing.mark`. */}
            {drawing.mark === "shape" && (
              <>
                <Section title="Colour by">
                  <RadioGroup
                    aria-label="Colour by"
                    value={drawing.kind}
                    disabled={disabled}
                    onValueChange={(kind) => set({ kind })}
                    className="grid gap-2 @md:grid-cols-3"
                  >
                    <Radio
                      variant="card"
                      value="simple"
                      label="One colour"
                      description="Every feature alike."
                    />
                    <Radio
                      variant="card"
                      value="categorized"
                      label="Categories"
                      description="A colour per value of an attribute."
                      disabled={attributes.length === 0}
                    />
                    <Radio
                      variant="card"
                      value="graduated"
                      label="Classes"
                      description={
                        numeric.length === 0
                          ? "Needs a numeric attribute."
                          : "Colour ramp over a number."
                      }
                      disabled={numeric.length === 0}
                    />
                  </RadioGroup>
                  {drawing.kind === "categorized" && (
                    <CategorizedEditor
                      layer={layer}
                      settings={drawing.categorized}
                      onChange={(categorized) => set({ categorized })}
                    />
                  )}
                  {drawing.kind === "graduated" && (
                    <GraduatedEditor
                      layer={layer}
                      settings={drawing.graduated}
                      onChange={(graduated) => set({ graduated })}
                    />
                  )}
                </Section>

                <Section title="Appearance">
                  <Appearance family={family} model={drawing} set={set} />
                </Section>

                <Section title="Size">
                  <SizeEditor layer={layer} family={family} model={drawing} set={set} />
                </Section>

                {(family === "point" || family === "geometry") && (
                  <Section title="Icon">
                    <IconEditor family={family} model={drawing} set={set} />
                  </Section>
                )}
              </>
            )}

            <Section title="Labels">
              <LabelEditor layer={layer} model={drawing} fonts={fonts} set={set} />
            </Section>
          </Fragment>
          {!several && (
            <div className="space-y-1">
              <AddDrawingButton
                model={model}
                disabled={disabled}
                onAdd={() => run((current) => addDrawing(current, family))}
              />
              <p className="text-xs text-neutral-500">
                {ADD_DRAWING_HELP} {NEW_DRAWING_HELP}
              </p>
            </div>
          )}
        </Fieldset>
      </div>
    </EditorDisabled.Provider>
  );
}

/** The message for a setting that names a field the layer no longer has. */
function goneField(layer: Layer, name: string | undefined): string | undefined {
  // A remote layer's fields aren't known.
  if (!name || layer.sourceType === "remote") return undefined;
  if (layer.attributes.some((attribute) => attribute.name === name)) return undefined;
  return `The layer no longer has “${name}”. Choose another field.`;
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

/**
 * A number in a range (Base UI NumberField). A value out of range or empty is
 * shown with a message and not reported; the steppers and leaving the field
 * clamp it.
 */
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
  const id = useId();
  const disabled = useContext(EditorDisabled);
  // What was typed, while it differs from `value`; a new `value` from outside wins.
  const [typed, setTyped] = useState<{ number: number | null; base: number } | null>(null);
  const current = typed !== null && typed.base === value ? typed.number : value;
  const invalid = current === null || current < min || current > max;
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium text-neutral-800">
        {label}
      </label>
      <KitNumberField
        id={id}
        value={current}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        invalid={invalid}
        aria-describedby={invalid ? `${id}-error` : undefined}
        onValueChange={(next) => {
          setTyped({ number: next, base: value });
          if (next !== null && next >= min && next <= max) onChange(next);
        }}
      />
      {invalid && (
        <p id={`${id}-error`} className="text-xs text-red-600">
          Between {min} and {max}.
        </p>
      )}
    </div>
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
  model: Drawing;
  set: (change: Partial<Omit<Drawing, "id">>) => void;
}) {
  const hasPolygons = family === "polygon" || family === "geometry";
  const hasLines = family === "line" || family === "geometry";
  const hasPoints = family === "point" || family === "geometry";
  const iconOnly = family === "point" && usesIcon(model);
  return (
    <div className="grid gap-4 @sm:grid-cols-2">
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
      {hasLines && !model.size && (
        <NumberField
          label="Line width (px)"
          value={model.lineWidth}
          min={0}
          max={50}
          step={0.5}
          onChange={(lineWidth) => set({ lineWidth })}
        />
      )}
      {hasPoints && !iconOnly && !model.size && (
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

const INTEGER_TYPES = /^(smallint|integer|bigint|int2|int4|int8|int)$/i;

/**
 * The numeric attributes a size can follow: those the tiles carry. An integer
 * primary key is a tile's feature id, not one of its properties, in every
 * serving mode (server: tiles/live.ts; worker: vector_tile_build.py).
 */
export function sizeAttributes(layer: Layer) {
  return layer.attributes.filter(
    (attribute) =>
      isNumericType(attribute.type) &&
      !(attribute.name === layer.primaryKey && INTEGER_TYPES.test(attribute.type.trim())),
  );
}

/** What grows with zoom in a layer of this geometry: "Outlines are", "Circles and lines are"… */
export function grows(family: GeometryFamily, icon: boolean): string {
  const points = icon ? "Icons" : "Circles";
  switch (family) {
    case "point":
      return `${points} are`;
    case "line":
      return "Lines are";
    case "polygon":
      return "Outlines are";
    case "geometry":
      return `${points}, lines and outlines are`;
  }
}

/** Any number a value in the data can be. */
const ANY = 1e15;

/**
 * Size from a field and growth with zoom. Both change the radius and the
 * widths the form writes; neither has options for how.
 */
function SizeEditor({
  layer,
  family,
  model,
  set,
}: {
  layer: Layer;
  family: GeometryFamily;
  model: Drawing;
  set: (change: Partial<Omit<Drawing, "id">>) => void;
}) {
  const disabled = useContext(EditorDisabled);
  const { load, loading, error } = useStatsLoader(layer.id);
  const [range, setRange] = useState<{ min: number; max: number } | null>(null);
  const hasLines = family === "line" || family === "geometry";
  const hasPoints = family === "point" || family === "geometry";
  const iconOnly = family === "point" && usesIcon(model);
  const sized = (hasLines || hasPoints) && !iconOnly;
  const attributes = sizeAttributes(layer);
  const size = model.size ?? null;
  const zoom = model.zoom ?? null;

  async function choose(current: SizeSettings, attribute: string) {
    const base = { ...current, attribute };
    set({ size: base });
    setRange(null);
    if (!attribute) return;
    const stats = await load(attribute);
    if (!stats?.numeric) return;
    const { min, max } = stats.numeric;
    setRange({ min, max });
    set({ size: { ...base, min, max } });
  }

  const what =
    hasPoints && hasLines
      ? "Circle radius and line width follow"
      : hasPoints
        ? "The circle radius follows"
        : "The line width follows";

  return (
    <div className="space-y-3">
      {sized && (
        <Checkbox
          label="Size from a field"
          description={
            attributes.length === 0 ? "Needs a numeric attribute." : `${what} a number in the data.`
          }
          checked={size !== null}
          disabled={disabled || attributes.length === 0}
          onCheckedChange={(checked) =>
            set({
              size: checked
                ? { attribute: "", min: 0, max: 0, radius: [3, 16], width: [1, 8] }
                : null,
            })
          }
        />
      )}
      {sized && size && (
        <>
          <div className="flex items-end gap-2">
            <SelectField
              disabled={disabled}
              className="flex-1"
              label="Size attribute"
              value={size.attribute}
              error={goneField(layer, size.attribute)}
              placeholder="Choose a numeric attribute"
              options={attributes.map((attribute) => ({
                value: attribute.name,
                label: fieldOptionWithType(layer, attribute),
              }))}
              onChange={(event) => void choose(size, event.target.value)}
            />
            {size.attribute && (
              <Button onClick={() => void choose(size, size.attribute)} busy={loading}>
                {!loading && <LuRefreshCw className="size-4" aria-hidden />}
                Reload range
              </Button>
            )}
          </div>
          {loading && <Spinner className="size-4 text-neutral-500" label="Loading the range" />}
          {error && <Alert>{error}</Alert>}
          {size.attribute && (
            <>
              <div className="grid gap-4 @sm:grid-cols-2">
                {hasPoints && (
                  <>
                    <NumberField
                      label="Smallest radius (px)"
                      value={size.radius[0]}
                      min={0}
                      max={50}
                      step={0.5}
                      onChange={(value) =>
                        set({ size: { ...size, radius: [value, size.radius[1]] } })
                      }
                    />
                    <NumberField
                      label="Largest radius (px)"
                      value={size.radius[1]}
                      min={0}
                      max={100}
                      step={0.5}
                      onChange={(value) =>
                        set({ size: { ...size, radius: [size.radius[0], value] } })
                      }
                    />
                  </>
                )}
                {hasLines && (
                  <>
                    <NumberField
                      label="Thinnest line (px)"
                      value={size.width[0]}
                      min={0}
                      max={50}
                      step={0.5}
                      onChange={(value) =>
                        set({ size: { ...size, width: [value, size.width[1]] } })
                      }
                    />
                    <NumberField
                      label="Widest line (px)"
                      value={size.width[1]}
                      min={0}
                      max={50}
                      step={0.5}
                      onChange={(value) =>
                        set({ size: { ...size, width: [size.width[0], value] } })
                      }
                    />
                  </>
                )}
                <NumberField
                  label="Value drawn smallest"
                  value={size.min}
                  min={-ANY}
                  max={ANY}
                  step={1}
                  onChange={(min) => set({ size: { ...size, min } })}
                />
                <NumberField
                  label="Value drawn largest"
                  value={size.max}
                  min={-ANY}
                  max={ANY}
                  step={1}
                  onChange={(max) => set({ size: { ...size, max } })}
                />
              </div>
              {!loading && !(size.max > size.min) && (
                <p className="text-xs text-amber-800">
                  The value drawn largest must be greater than the one drawn smallest; until then
                  everything has one size.
                </p>
              )}
              <p className="text-xs text-neutral-500">
                {range &&
                  `The data goes from ${formatNumber(range.min)} to ${formatNumber(range.max)}. `}
                {hasPoints &&
                  "Circles are sized by area, and small ones are drawn over large ones. "}
                {hasLines && "Line width is in proportion to the value. "}
                Values outside the two ends are drawn like the nearest end, and features without a
                value at the smallest size.
              </p>
            </>
          )}
        </>
      )}
      {iconOnly && (
        <p className="text-sm text-neutral-500">
          An icon has one size for every point; circles can follow a number.
        </p>
      )}
      <Checkbox
        label="Grow when zooming in"
        description={`${grows(family, usesIcon(model))} drawn larger on a map that is zoomed in.`}
        checked={zoom !== null}
        disabled={disabled}
        onCheckedChange={(checked) => set({ zoom: checked ? DEFAULT_ZOOM : null })}
      />
      {zoom && (
        <>
          <div className="grid items-end gap-4 @sm:grid-cols-3">
            <NumberField
              label="From zoom"
              value={zoom.from}
              min={0}
              max={24}
              step={1}
              onChange={(from) => set({ zoom: { ...zoom, from } })}
            />
            <NumberField
              label="To zoom"
              value={zoom.to}
              min={0}
              max={24}
              step={1}
              onChange={(to) => set({ zoom: { ...zoom, to } })}
            />
            <NumberField
              label="Times as large"
              value={zoom.factor}
              min={1}
              max={20}
              step={0.5}
              onChange={(factor) => set({ zoom: { ...zoom, factor } })}
            />
          </div>
          {zoom.to > zoom.from ? (
            <p className="text-xs text-neutral-500">
              Up to zoom {formatNumber(zoom.from)} the sizes are as set here. From there they grow
              evenly, and from zoom {formatNumber(zoom.to)} on they are {formatNumber(zoom.factor)}{" "}
              times as large.
            </p>
          ) : (
            <p className="text-xs text-amber-800">
              The second zoom must be greater than the first; until then nothing grows.
            </p>
          )}
        </>
      )}
    </div>
  );
}

/** Where the statistics come from when the server doesn't give them: for those who don't manage the layer. */
export const StatsSource = createContext<
  ((attribute: string, classes: number) => AttributeStats | null) | null
>(null);

/** Loads stats for an attribute on demand; returns the loader and its state. */
function useStatsLoader(layerId: string) {
  const source = useContext(StatsSource);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function load(attribute: string, classes?: number): Promise<AttributeStats | null> {
    if (source) {
      const stats = source(attribute, classes ?? 5);
      setError(
        stats ? null : "The map shows no feature with a value here. Move to where some are.",
      );
      return stats;
    }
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
  const disabled = useContext(EditorDisabled);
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
          disabled={disabled}
          className="flex-1"
          label="Attribute"
          value={settings?.attribute ?? ""}
          placeholder="Choose an attribute"
          error={goneField(layer, settings?.attribute)}
          options={layer.attributes.map((attribute) => ({
            value: attribute.name,
            label: fieldOptionWithType(layer, attribute),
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
            <ul aria-label="Categories" className="grid gap-3 @sm:grid-cols-2">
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
  const disabled = useContext(EditorDisabled);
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
      <div className="grid gap-3 @sm:grid-cols-2">
        <SelectField
          disabled={disabled}
          label="Attribute"
          value={current.attribute}
          placeholder="Choose a numeric attribute"
          error={goneField(layer, current.attribute)}
          options={numeric.map((attribute) => ({
            value: attribute.name,
            label: fieldOptionWithType(layer, attribute),
          }))}
          onChange={(event) => void reclassify({ ...current, attribute: event.target.value })}
        />
        <SelectField
          disabled={disabled}
          label="Method"
          value={current.method}
          options={METHODS}
          onChange={(event) =>
            void reclassify({ ...current, method: event.target.value as BreakMethod })
          }
        />
        <SelectField
          disabled={disabled}
          label="Classes"
          value={String(current.classes)}
          options={Array.from({ length: 9 }, (_, index) => ({
            value: String(index + 2),
            label: String(index + 2),
          }))}
          onChange={(event) => void reclassify({ ...current, classes: Number(event.target.value) })}
        />
        <SelectField
          disabled={disabled}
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
  model: Drawing;
  fonts: string[];
  set: (change: Partial<Omit<Drawing, "id">>) => void;
}) {
  const disabled = useContext(EditorDisabled);
  const label = model.label;
  const fontOptions = [...new Set([...(label ? [label.font] : []), ...fonts])];
  return (
    <div className="space-y-3">
      <Checkbox
        label="Show labels"
        checked={label !== null}
        disabled={disabled || layer.attributes.length === 0}
        onCheckedChange={(checked) =>
          set({
            label: checked ? defaultLabel(layer.attributes[0]?.name ?? "", fonts) : null,
          })
        }
      />
      {layer.attributes.length === 0 && (
        <p className="text-xs text-neutral-500">The layer has no attributes to label with.</p>
      )}
      {label && (
        <div className="grid gap-4 @sm:grid-cols-2">
          <SelectField
            disabled={disabled}
            label="Label attribute"
            value={label.attribute}
            error={goneField(layer, label.attribute)}
            options={layer.attributes.map((attribute) => ({
              value: attribute.name,
              label: fieldOption(layer, attribute.name),
            }))}
            onChange={(event) => set({ label: { ...label, attribute: event.target.value } })}
          />
          <SelectField
            disabled={disabled}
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
  family,
  model,
  set,
}: {
  family: GeometryFamily;
  model: Drawing;
  set: (change: Partial<Omit<Drawing, "id">>) => void;
}) {
  const disabled = useContext(EditorDisabled);
  const icon = model.icon;
  const { data, error, isLoading } = useSWR<{ spriteSets: SpriteSet[] }, ApiError>(
    icon ? "/api/sprite-sets" : null,
  );
  const sets = data?.spriteSets ?? [];
  const chosenSet = icon ? sets.find((spriteSet) => spriteSet.slug === icon.set) : undefined;
  const { data: index } = useSpriteIndex(chosenSet?.spriteUrl ?? null);
  // As built, which can lag behind the set's setting.
  const chosen = icon ? index?.[icon.name] : undefined;

  if (model.kind !== "simple") {
    return (
      <p className="text-sm text-neutral-500">
        Icons are for one-colour styles; categories and classes draw circles.
      </p>
    );
  }

  return (
    <div className="space-y-3">
      <Checkbox
        label="Draw points with an icon"
        checked={icon !== null}
        disabled={disabled}
        onCheckedChange={(checked) =>
          set({ icon: checked ? { set: "default", name: "", size: 1 } : null })
        }
      />
      {icon && (
        <>
          {isLoading && <Spinner className="size-4 text-neutral-500" label="Loading icons" />}
          {error && <Alert>{error.message}</Alert>}
          {data && (
            <div className="grid gap-4 @sm:grid-cols-2">
              <SelectField
                disabled={disabled}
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
          {chosen?.sdf && family === "point" && (
            <ColorField
              label="Icon colour"
              value={model.color}
              onChange={(color) => set({ color })}
            />
          )}
          {chosen && !chosen.sdf && (
            <p className="text-xs text-neutral-500">
              This set keeps its icons' own colours. An admin can make it recolourable under Assets
              › Icons.
            </p>
          )}
          {chosenSet && chosenSet.icons.length > 0 && (
            <RadioGroup
              aria-label="Icon"
              value={icon.name}
              disabled={disabled}
              onValueChange={(name) => set({ icon: { ...icon, name } })}
              className="flex flex-wrap gap-2"
            >
              {chosenSet.icons.map((item) => (
                <Radio
                  key={item.id}
                  variant="card"
                  value={item.name}
                  className="w-28 p-2"
                  label={
                    <span className="flex flex-col items-center gap-1">
                      <SpriteIcon set={chosenSet} icon={item} index={index} />
                      <span
                        title={item.name}
                        className="w-full truncate text-center font-mono text-xs"
                      >
                        {item.name}
                      </span>
                    </span>
                  }
                />
              ))}
            </RadioGroup>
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
