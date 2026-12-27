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
import type { ApiError } from "../api/client.ts";
import type { Layer, SpriteSet } from "../api/types.ts";
import { SpriteIcon, useSpriteIndex } from "../assets/sprite.tsx";
import { fieldOptionWithType } from "../layers/fieldText.ts";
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
import { CategorizedEditor, GraduatedEditor } from "./ColourEditors.tsx";
import {
  ADD_BUTTON,
  ADD_DRAWING_HELP,
  AddDrawingButton,
  DrawingList,
  DrawingSettings,
  MarkChoice,
  NAME_BUTTON,
  NEW_DRAWING_HELP,
} from "./DrawingList.tsx";
import { LabelEditor } from "./LabelEditor.tsx";
import { LineSections, OrderSection } from "./LineEditor.tsx";
import { labelAttributes, labelForMark, newLabel } from "./labelStart.ts";
import { orderAlong } from "./lines.ts";
import { HeatEditor, RaisedEditor } from "./MarkEditors.tsx";
import {
  addDrawing,
  changeDrawing,
  DEFAULT_ZOOM,
  type Drawing,
  drawingOf,
  duplicateDrawing,
  type EditorModel,
  type GeometryFamily,
  hasOwnPlace,
  isNumericType,
  type LabelSettings,
  moveDrawing,
  removeDrawing,
  type SizeSettings,
  shownName,
  usesIcon,
} from "./model.ts";
import { showCircles } from "./showCircles.ts";
import { useStatsLoader } from "./stats.ts";

export { StatsSource } from "./stats.ts";

/**
 * The editor's `disabled`, for every control inside it: Base UI controls are not
 * disabled by a surrounding fieldset, so each one is told (D-140).
 */
export const EditorDisabled = createContext(false);

const NONE: ReadonlySet<string> = new Set();

const nameButton = (form: HTMLElement | null, id: string) =>
  form?.querySelector<HTMLElement>(`[${NAME_BUTTON}="${CSS.escape(id)}"]`);

/** Brings the list of drawings into view, with the focus on one of them. */
function toList(form: HTMLElement | null, id: string) {
  const button = nameButton(form, id);
  button?.closest("section")?.scrollIntoView?.({ block: "start" });
  button?.focus({ preventScroll: true });
}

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
  /** The labels that "Only labels" switched on, by drawing: they go with it while nobody changed them. */
  const startedLabels = useRef(new Map<string, LabelSettings>());
  const set = (change: Partial<Omit<Drawing, "id">>) => {
    const { mark } = change;
    if (mark === "none" && !drawing.label && labelAttributes(layer).length > 0) {
      // It would draw nothing without them.
      const label = newLabel(layer, family, { ...drawing, mark }, model.drawings);
      startedLabels.current.set(id, label);
      change = { label, ...change };
    } else if (mark && drawing.label && drawing.label === startedLabels.current.get(id)) {
      change = { label: null, ...change };
    }
    onChange((current) => {
      const { drawings } = current;
      const before = drawings.find((item) => item.id === id);
      // A label counts its distance from another place once its drawing draws labels only.
      const label =
        before && change.mark !== undefined && change.label === undefined
          ? { label: labelForMark(drawings, before, change.mark, family) }
          : {};
      return changeDrawing(current, id, { ...label, ...change });
    });
  };
  const several = model.drawings.length > 1;
  /** Its features can be raised, or drawn as a heat map (D-234). */
  const marked = family !== "line";
  const attributes = layer.attributes;
  const numeric = attributes.filter((attribute) => isNumericType(attribute.type));
  const canFilter =
    layer.kind === "vector" &&
    layer.sourceType !== "remote" &&
    attributes.some((attribute) => attribute.name !== layer.geometryColumn);

  const root = useRef<HTMLDivElement>(null);
  // Where the focus goes once the list is drawn again: a drawing's button, or "Add a drawing".
  // `whole`: the list is new, or far from what was pressed.
  const [focusOn, setFocusOn] = useState<{ id: string; whole?: boolean } | null>(null);
  useEffect(() => {
    if (!focusOn) return;
    const { id: target, whole } = focusOn;
    if (whole) toList(root.current, target);
    else {
      const found =
        nameButton(root.current, target) ??
        root.current?.querySelector<HTMLElement>(`[${ADD_BUTTON}]`);
      found?.focus();
    }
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
    if (next.id === null) return null;
    onChange((current) => change(current).model);
    setChosen(next.id);
    // An id that a deleted drawing had may still be hidden; a new drawing is seen.
    onHide?.(next.id, false);
    return next.id;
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
              onClick={() => toList(root.current, id)}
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
              // One drawing: the same settings, folded away until one of them is used. What it
              // draws stays in view where there is more to choose than labels.
              <>
                {marked && (
                  <Section title="What it draws">
                    <MarkChoice
                      layer={layer}
                      drawing={drawing}
                      short
                      disabled={disabled}
                      set={set}
                    />
                  </Section>
                )}
                <div className="rounded-lg border border-neutral-200 bg-surface p-4">
                  <Collapsible
                    summary={
                      marked
                        ? "Which features, and from which zoom"
                        : "What it draws, which features, and from which zoom"
                    }
                    // Someone who can't change the style can't open it either, inside the disabled fieldset.
                    defaultOpen={
                      hasOwnPlace(marked ? { ...drawing, mark: "shape" } : drawing) || disabled
                    }
                    triggerClassName="text-sm font-semibold text-neutral-900"
                  >
                    <div className="pt-1">
                      <DrawingSettings
                        layer={layer}
                        drawing={drawing}
                        several={false}
                        markOutside={marked}
                        canFilter={canFilter}
                        disabled={disabled}
                        set={set}
                      />
                    </div>
                  </Collapsible>
                </div>
              </>
            )}
            {(drawing.mark === "shape" || drawing.mark === "raised") && (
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
                    description="A colour per value of a field."
                    disabled={attributes.length === 0}
                  />
                  <Radio
                    variant="card"
                    value="graduated"
                    label="Classes"
                    description={
                      numeric.length === 0 ? "Needs a number field." : "Colour ramp over a number."
                    }
                    disabled={numeric.length === 0}
                  />
                </RadioGroup>
                {drawing.kind === "categorized" && (
                  <CategorizedEditor
                    layer={layer}
                    settings={drawing.categorized}
                    disabled={disabled}
                    gone={goneField(layer, drawing.categorized?.attribute)}
                    onChange={(categorized) => set({ categorized })}
                  />
                )}
                {drawing.kind === "graduated" && (
                  <GraduatedEditor
                    layer={layer}
                    settings={drawing.graduated}
                    disabled={disabled}
                    gone={goneField(layer, drawing.graduated?.attribute)}
                    onChange={(graduated) => set({ graduated })}
                  />
                )}
              </Section>
            )}
            {drawing.mark === "raised" && (
              <RaisedEditor layer={layer} drawing={drawing} set={set} />
            )}
            {drawing.mark === "heat" && (
              <HeatEditor
                layer={layer}
                family={family}
                model={model}
                drawing={drawing}
                set={set}
                onChangeOther={(other, change) =>
                  onChange((current) => changeDrawing(current, other, change))
                }
                onShowCircles={() => {
                  const added = run((current) => showCircles(current, id, family, layer.extent));
                  // Its button is gone with this form: to the new drawing in the list.
                  if (added !== null) setFocusOn({ id: added, whole: true });
                }}
              />
            )}
            {drawing.mark === "shape" && (
              <>
                <Section title="Appearance">
                  <Appearance family={family} model={drawing} set={set} />
                </Section>

                <Section title="Size">
                  <SizeEditor layer={layer} family={family} model={drawing} set={set} />
                </Section>

                <LineSections family={family} model={drawing} set={set} />
                <OrderSection layer={layer} family={family} model={drawing} set={set} />

                {(family === "point" || family === "geometry") && (
                  <Section title="Icon">
                    <IconEditor family={family} model={drawing} set={set} />
                  </Section>
                )}
              </>
            )}

            <Section title="Labels">
              <LabelEditor
                layer={layer}
                family={family}
                model={drawing}
                drawings={model.drawings}
                fonts={fonts}
                set={set}
              />
            </Section>
          </Fragment>
          {!several && (
            <div className="space-y-1">
              <AddDrawingButton
                model={model}
                disabled={disabled}
                onAdd={() => {
                  const added = run((current) => addDrawing(current, family));
                  // This button goes, and the list comes far above it.
                  if (added !== null) setFocusOn({ id: added, whole: true });
                }}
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
export function goneField(layer: Layer, name: string | undefined): string | undefined {
  // A remote layer's fields aren't known.
  if (!name || layer.sourceType === "remote") return undefined;
  if (layer.attributes.some((attribute) => attribute.name === name)) return undefined;
  return `The layer no longer has “${name}”. Choose another field.`;
}

export function Section({ title, children }: { title: string; children: ReactNode }) {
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
export function NumberField({
  label,
  value,
  min,
  max,
  step,
  description,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  description?: string | undefined;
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
        aria-describedby={
          [invalid && `${id}-error`, description && `${id}-description`]
            .filter(Boolean)
            .join(" ") || undefined
        }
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
      {description && (
        <p id={`${id}-description`} className="text-xs text-neutral-500">
          {description}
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

export function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toPrecision(4).replace(/\.?0+$/, "");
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

  /** Circles alone: in mixed geometry an order is of lines and polygons too. */
  const along = (attribute: string) => {
    const order = orderAlong(model.order, size?.attribute ?? "", attribute);
    return family === "point" && order !== model.order && order !== undefined ? { order } : {};
  };
  /** Small circles lie on top: from the size itself, or from an order by the same field. */
  const smallOnTop =
    !model.order || (model.order.attribute === size?.attribute && model.order.top === "small");

  async function choose(current: SizeSettings, attribute: string) {
    const base = { ...current, attribute };
    set({ size: base, ...along(attribute) });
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
            attributes.length === 0 ? "Needs a number field." : `${what} a number in the data.`
          }
          checked={size !== null}
          disabled={disabled || attributes.length === 0}
          onCheckedChange={(checked) =>
            set({
              size: checked
                ? { attribute: "", min: 0, max: 0, radius: [3, 16], width: [1, 8] }
                : null,
              ...(!checked && along("")),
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
              label="Size field"
              value={size.attribute}
              error={goneField(layer, size.attribute)}
              placeholder="Choose a number field"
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
                  `Circles are sized by area${smallOnTop ? ", and small ones are drawn over large ones" : ""}. `}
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
