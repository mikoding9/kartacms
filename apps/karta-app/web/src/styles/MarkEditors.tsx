/**
 * The form of the two marks beside a feature's ordinary shape (D-234): raised
 * polygons and a heat map of points. The cards that choose them, and a section
 * each for what they draw by (marks.ts).
 */
import { useContext, useRef, useState } from "react";
import { LuPlus, LuRefreshCw } from "react-icons/lu";
import type { Layer } from "../api/types.ts";
import { fieldOptionWithType } from "../layers/fieldText.ts";
import { SelectField } from "../layers/shared.tsx";
import {
  Alert,
  Button,
  Checkbox,
  ColorField,
  Radio,
  RadioGroup,
  Spinner,
  Tooltip,
} from "../ui/index.tsx";
import { isRampName, RAMP_LABELS, RAMPS, type RampName } from "./colors.ts";
import { FULL_HELP } from "./DrawingList.tsx";
import { growTo, startGrow } from "./heatStart.ts";
import {
  DEFAULT_HEAT,
  DEFAULT_RAISED,
  type HeatSettings,
  isWeighed,
  type RaisedSettings,
} from "./marks.ts";
import {
  canAddDrawing,
  type Drawing,
  type EditorModel,
  type GeometryFamily,
  shownName,
} from "./model.ts";
import { circlesOf, circlesZoom } from "./showCircles.ts";
import { useStatsLoader } from "./stats.ts";
import {
  EditorDisabled,
  formatNumber,
  goneField,
  NumberField,
  Section,
  sizeAttributes,
} from "./VisualEditor.tsx";

type Set = (change: Partial<Omit<Drawing, "id">>) => void;
type ChangeOther = (id: string, change: Partial<Omit<Drawing, "id">>) => void;

const RED_FIRST: RampName = "red-yellow-blue";

/** The cards of "What it draws" for a geometry that can be raised or drawn as heat. */
export function MarkCards({ family, short }: { family: GeometryFamily; short: boolean }) {
  const mixed = family === "geometry";
  return (
    <>
      {(family === "polygon" || mixed) && (
        <Radio
          variant={short ? "plain" : "card"}
          value="raised"
          label="Raised shapes"
          description={
            short
              ? undefined
              : `${mixed ? "The polygons" : "Polygons"} with a height, for buildings. Seen on a tilted map.`
          }
        />
      )}
      {(family === "point" || mixed) && (
        <Radio
          variant={short ? "plain" : "card"}
          value="heat"
          label="Heat map"
          description={
            short
              ? undefined
              : `Where ${mixed ? "the points" : "points"} are many, in one glow of colour.`
          }
        />
      )}
    </>
  );
}

/** Metres, or how many for each unit: a population can be drawn as a height too. */
const MOST = 1e7;

const NO_NUMBERS = "Needs a number field.";

/** Says of a field that the layer no longer has what the map shows without it. */
const goneSo = (layer: Layer, name: string, so: string) =>
  goneField(layer, name) && `The layer no longer has “${name}”, so ${so}. Choose another field.`;

/** A number field of the layer to take a length from, and the metres each of its units is. */
function FieldInMetres({
  layer,
  label,
  attribute,
  without,
  factorLabel,
  factor,
  onAttribute,
  onFactor,
}: {
  layer: Layer;
  label: string;
  attribute: string;
  /** What the shapes do when the layer no longer has the field. */
  without: string;
  factorLabel: string;
  factor: number;
  onAttribute: (name: string) => void;
  onFactor: (factor: number) => void;
}) {
  const disabled = useContext(EditorDisabled);
  return (
    <div className="grid gap-4 @sm:grid-cols-2">
      <SelectField
        disabled={disabled}
        label={label}
        value={attribute}
        error={goneSo(layer, attribute, without)}
        placeholder="Choose a number field"
        options={sizeAttributes(layer).map((item) => ({
          value: item.name,
          label: fieldOptionWithType(layer, item),
        }))}
        onChange={(event) => onAttribute(event.target.value)}
      />
      <NumberField
        label={factorLabel}
        value={factor}
        min={0}
        max={MOST}
        step={1}
        onChange={onFactor}
      />
    </div>
  );
}

export function RaisedEditor({
  layer,
  drawing,
  set,
}: {
  layer: Layer;
  drawing: Drawing;
  set: Set;
}) {
  const disabled = useContext(EditorDisabled);
  const raised = drawing.raised ?? DEFAULT_RAISED;
  const change = (next: Partial<RaisedSettings>) => set({ raised: { ...raised, ...next } });
  const none = sizeAttributes(layer).length === 0;
  const { heightAttribute, baseAttribute } = raised;
  return (
    <>
      <Section title="Height">
        <RadioGroup
          aria-label="Height"
          value={heightAttribute === null ? "fixed" : "field"}
          disabled={disabled}
          onValueChange={(value) => change({ heightAttribute: value === "field" ? "" : null })}
          className="grid gap-2 @md:grid-cols-2"
        >
          <Radio
            variant="card"
            value="fixed"
            label="One height"
            description="Every shape alike, in metres."
          />
          <Radio
            variant="card"
            value="field"
            label="From a field"
            description={none ? NO_NUMBERS : "A height, or a number of storeys."}
            disabled={none && heightAttribute === null}
          />
        </RadioGroup>
        {heightAttribute === null ? (
          <NumberField
            label="Height (m)"
            value={raised.height}
            min={0}
            max={MOST}
            step={1}
            onChange={(height) => change({ height })}
          />
        ) : (
          <>
            <FieldInMetres
              layer={layer}
              label="Height field"
              attribute={heightAttribute}
              without="the shapes lie flat on the ground"
              factorLabel="Metres for each unit"
              factor={raised.factor}
              onAttribute={(name) => change({ heightAttribute: name })}
              onFactor={(factor) => change({ factor })}
            />
            <p className="text-xs text-neutral-500">
              {heightAttribute === "" &&
                `Until a field is chosen, every shape is ${formatNumber(raised.height)} m high. `}
              1 for a field that is in metres, 3 for a number of storeys. A feature without a height
              is drawn flat on the ground.
            </p>
          </>
        )}
        <Checkbox
          label="Base from a field"
          description={
            none
              ? NO_NUMBERS
              : "Where a shape starts above the ground, for a bridge or the upper part of a tower."
          }
          checked={baseAttribute !== null}
          disabled={disabled || (none && baseAttribute === null)}
          onCheckedChange={(checked) =>
            change(
              checked
                ? { baseAttribute: "", baseFactor: heightAttribute ? raised.factor : 1 }
                : { baseAttribute: null },
            )
          }
        />
        {baseAttribute === null ? (
          <NumberField
            label="Base height (m)"
            value={raised.base}
            min={0}
            max={MOST}
            step={1}
            onChange={(base) => change({ base })}
          />
        ) : (
          <FieldInMetres
            layer={layer}
            label="Base field"
            attribute={baseAttribute}
            without="the shapes start on the ground"
            factorLabel="Metres for each unit of the base"
            factor={raised.baseFactor}
            onAttribute={(name) => change({ baseAttribute: name })}
            onFactor={(baseFactor) => change({ baseFactor })}
          />
        )}
        {heightAttribute === null && baseAttribute === null && raised.base >= raised.height && (
          <p className="text-xs text-amber-800">
            The base is not below the height, so the shapes have no walls.
          </p>
        )}
      </Section>
      <Section title="Appearance">
        <div className="grid gap-4 @sm:grid-cols-2">
          {drawing.kind === "simple" && (
            <ColorField label="Colour" value={drawing.color} onChange={(color) => set({ color })} />
          )}
          <NumberField
            label="Opacity (0 to 1)"
            value={raised.opacity}
            min={0}
            max={1}
            step={0.05}
            onChange={(opacity) => change({ opacity })}
          />
        </div>
        <Alert tone="info" title="Tilt the map to see the heights">
          Seen from straight above, a raised shape looks flat. Drag the compass, the arrow under the
          zoom buttons, or drag the map with the right mouse button or with two fingers up or down.
          A map opens tilted when its opening view is saved that way, and a saved view keeps its
          tilt too. If the basemap draws buildings of its own, they mix with these: Basemap › Hide
          buildings in the map editor takes them away.
        </Alert>
        <p className="text-xs text-neutral-500">
          Raised shapes hide each other as they would outside, whatever the order of the drawings.
          They cover the drawings below them in the list. Labels, and drawings above them, are drawn
          over them, at the height of the ground.
          {geometryNote(layer)}
        </p>
      </Section>
    </>
  );
}

/** Said where a layer holds more than polygons. */
const geometryNote = (layer: Layer) =>
  /polygon|surface/i.test(layer.geometryType ?? "")
    ? ""
    : " Lines and points of this layer are not in this drawing: add another one for them.";

export function HeatEditor({
  layer,
  family,
  model,
  drawing,
  set,
  onShowCircles,
  onChangeOther,
}: {
  layer: Layer;
  family: GeometryFamily;
  model: EditorModel;
  drawing: Drawing;
  set: Set;
  onChangeOther: ChangeOther;
  /** Ends the heat map at a zoom and adds the drawing that follows it. */
  onShowCircles: () => void;
}) {
  const disabled = useContext(EditorDisabled);
  const { load, loading, error } = useStatsLoader(layer.id);
  const [range, setRange] = useState<{ min: number; max: number } | null>(null);
  const heat = drawing.heat ?? DEFAULT_HEAT;
  const change = (next: Partial<HeatSettings>) => set({ heat: { ...heat, ...next } });
  const attributes = sizeAttributes(layer);
  const { weightAttribute, grow } = heat;

  async function choose(attribute: string) {
    const base = { ...heat, weightAttribute: attribute };
    setRange(null);
    // The range of the field before says nothing of this one.
    set({ heat: attribute === weightAttribute ? base : { ...base, min: 0, max: 0 } });
    if (!attribute) return;
    const stats = await load(attribute);
    if (!stats?.numeric) return;
    const { min, max } = stats.numeric;
    setRange({ min, max });
    set({ heat: { ...base, min, max } });
  }

  return (
    <>
      <Section title="Heat">
        <div className="grid gap-4 @sm:grid-cols-2">
          <SelectField
            disabled={disabled}
            label="Colour ramp"
            value={heat.ramp}
            options={(Object.keys(RAMPS) as RampName[]).map((ramp) => ({
              value: ramp,
              label: RAMP_LABELS[ramp],
            }))}
            onChange={(event) => {
              const ramp = event.target.value;
              if (!isRampName(ramp)) return;
              // This one has red at its low end: the hot end stays the hot end.
              const turns = (ramp === RED_FIRST) !== (heat.ramp === RED_FIRST);
              change({ ramp, reverse: turns ? !heat.reverse : heat.reverse });
            }}
          />
          <NumberField
            label="Opacity (0 to 1)"
            value={heat.opacity}
            min={0}
            max={1}
            step={0.05}
            onChange={(opacity) => change({ opacity })}
          />
          <NumberField
            label="Radius (px)"
            value={heat.radius}
            min={1}
            max={200}
            step={1}
            onChange={(radius) => change({ radius })}
          />
          <NumberField
            label="Strength"
            value={heat.strength}
            min={0}
            max={100}
            step={0.1}
            onChange={(strength) => change({ strength })}
          />
        </div>
        <p className="text-xs text-neutral-500">
          The radius is how far the heat of one point reaches: larger is smoother. A greater
          strength brings the end of the ramp out where points are fewer. All one dark colour? Lower
          the strength or the radius. Where there is no heat, the map shows through.
          {family === "geometry" &&
            " Lines and polygons of this layer are not in this drawing: add another one for them."}
        </p>
        <Checkbox
          label="Turn the ramp round"
          description="On a dark map, let the ramp end in its light colour: a dark one looks like a hole."
          checked={heat.reverse}
          disabled={disabled}
          onCheckedChange={(reverse) => change({ reverse })}
        />
        <Checkbox
          label="Grow when zooming in"
          description="Points crowd together when zooming out, so the strength is less there. Without it, one strength is for every zoom."
          checked={grow !== null}
          disabled={disabled}
          onCheckedChange={(checked) => change({ grow: checked ? startGrow(layer) : null })}
        />
        {grow !== null && (
          <NumberField
            label="Full strength from zoom"
            value={grow.to}
            min={1}
            max={24}
            step={0.5}
            onChange={(to) => change({ grow: growTo(grow.from, to) })}
          />
        )}
        <Checkbox
          label="Weight from a field"
          description={
            attributes.length === 0
              ? NO_NUMBERS
              : "Points with a larger number give more heat. Without it, all count the same."
          }
          checked={weightAttribute !== null}
          disabled={disabled || (attributes.length === 0 && weightAttribute === null)}
          onCheckedChange={(checked) => {
            setRange(null);
            change({ weightAttribute: checked ? "" : null, min: 0, max: 0 });
          }}
        />
        {weightAttribute !== null && (
          <>
            <div className="flex items-end gap-2">
              <SelectField
                disabled={disabled}
                className="flex-1"
                label="Weight field"
                value={weightAttribute}
                error={
                  isWeighed(heat)
                    ? goneSo(layer, weightAttribute, "the heat map is empty")
                    : goneField(layer, weightAttribute)
                }
                placeholder="Choose a number field"
                options={attributes.map((attribute) => ({
                  value: attribute.name,
                  label: fieldOptionWithType(layer, attribute),
                }))}
                onChange={(event) => void choose(event.target.value)}
              />
              {weightAttribute && (
                <Button onClick={() => void choose(weightAttribute)} busy={loading}>
                  {!loading && <LuRefreshCw className="size-4" aria-hidden />}
                  Reload range
                </Button>
              )}
            </div>
            {loading && <Spinner className="size-4 text-neutral-500" label="Loading the range" />}
            {error && <Alert>{error}</Alert>}
            {weightAttribute && (
              <>
                <div className="grid gap-4 @sm:grid-cols-2">
                  <NumberField
                    label="Value that counts least"
                    value={heat.min}
                    min={-ANY}
                    max={ANY}
                    step={1}
                    onChange={(min) => change({ min })}
                  />
                  <NumberField
                    label="Value that counts most"
                    value={heat.max}
                    min={-ANY}
                    max={ANY}
                    step={1}
                    onChange={(max) => change({ max })}
                  />
                </div>
                {!loading && !isWeighed(heat) && (
                  <p className="text-xs text-amber-800">
                    The value that counts most must be greater than the one that counts least; until
                    then all points count the same.
                  </p>
                )}
                <p className="text-xs text-neutral-500">
                  {range &&
                    `The data goes from ${formatNumber(range.min)} to ${formatNumber(range.max)}. `}
                  The least still counts a tenth of the most, so that it shows. A feature without a
                  value counts nothing.
                </p>
              </>
            )}
          </>
        )}
      </Section>
      <Section title="Close by">
        <p className="text-sm text-neutral-700">
          A heat map shows where points are many, not one point: on a map nobody can click it or
          read a popup from it. Close by, the points themselves say more.
        </p>
        <CloseBy
          layer={layer}
          family={family}
          model={model}
          drawing={drawing}
          set={set}
          onChangeOther={onChangeOther}
          onShowCircles={onShowCircles}
        />
      </Section>
    </>
  );
}

/** Any number a value in the data can be. */
const ANY = 1e15;

/** What follows the heat map, or the button that adds it. */
function CloseBy({
  layer,
  family,
  model,
  drawing,
  set,
  onChangeOther,
  onShowCircles,
}: {
  layer: Layer;
  family: GeometryFamily;
  model: EditorModel;
  drawing: Drawing;
  set: Set;
  onChangeOther: ChangeOther;
  onShowCircles: () => void;
}) {
  const disabled = useContext(EditorDisabled);
  const text = useRef<HTMLDivElement>(null);
  const next = circlesOf(model, drawing);
  if (next) {
    const name = `“${shownName(next)}”`;
    const { minZoom: start } = next;
    const end = drawing.maxZoom ?? null;
    /** The button goes when they meet: the focus stays with what is said of them. */
    const join = (label: string, run: () => void) => (
      <Button
        disabled={disabled}
        onClick={() => {
          run();
          text.current?.focus();
        }}
      >
        {label}
      </Button>
    );
    return (
      <div ref={text} tabIndex={-1} className="space-y-2 outline-none">
        <p className={end === start ? "text-xs text-neutral-500" : "text-xs text-amber-800"}>
          {end === null
            ? `${name} starts at zoom ${start}, and the heat map goes on under it.`
            : end === start
              ? `The heat map ends at zoom ${end}, and ${name} is drawn from there on.`
              : end > start
                ? `The heat map ends at zoom ${end} and ${name} starts at ${start}: between them both are drawn.`
                : `The heat map ends at zoom ${end} and ${name} starts at ${start}: between them neither is drawn.`}
        </p>
        {end === null
          ? join(`End the heat map at zoom ${start}`, () => set({ maxZoom: start }))
          : end !== start &&
            join(`Start ${name} at zoom ${end}`, () => onChangeOther(next.id, { minZoom: end }))}
      </div>
    );
  }
  const zoom = circlesZoom(drawing, layer.extent);
  if (zoom === null) return null;
  const full = !canAddDrawing(model);
  const button = (
    <Button disabled={disabled || full} focusableWhenDisabled={full} onClick={onShowCircles}>
      <LuPlus className="size-4" aria-hidden />
      {family === "point" ? "Show circles" : "Show the shapes"} from zoom {zoom}
    </Button>
  );
  return (
    <div className="space-y-1">
      {full ? <Tooltip label={FULL_HELP}>{button}</Tooltip> : button}
      <p className="text-xs text-neutral-500">
        {full
          ? `${FULL_HELP} Delete one to make room.`
          : `Ends the heat map at zoom ${zoom} and adds a drawing of the same features from there on. Both zooms can be changed.`}
      </p>
    </div>
  );
}
