/**
 * The section "Labels" of the style form (D-231). The choices most labels need
 * are in view: the field, where it stands, its font, size and colour. The rest
 * is folded, and opens by itself where one of it is used.
 */
import { useContext } from "react";
import type { Layer } from "../api/types.ts";
import { fieldOption } from "../layers/fieldText.ts";
import { SelectField } from "../layers/shared.tsx";
import { Button, Checkbox, Collapsible, ColorField, Radio, RadioGroup } from "../ui/index.tsx";
import { labelAttributes, newLabel } from "./labelStart.ts";
import {
  distanceOf,
  hasDistance,
  isFromMiddle,
  type LabelPlace,
  MAX_DISTANCE,
  MAX_LETTER_SPACING,
  placeOf,
  placesFor,
} from "./labels.ts";
import {
  type Drawing,
  type GeometryFamily,
  type LabelSettings,
  sizeOf,
  usesIcon,
  zoomOf,
} from "./model.ts";
import { EditorDisabled, goneField, NumberField, sizeAttributes } from "./VisualEditor.tsx";

const PLACE_TEXT: Record<LabelPlace, string> = {
  above: "Above",
  below: "Below",
  left: "To the left",
  right: "To the right",
  center: "In the middle",
  line: "Along the line, on it",
  "line-above": "Along the line, above it",
  "line-below": "Along the line, below it",
};
/** Around a line's middle, where the text does not follow the line. */
const LEVEL_TEXT: Partial<Record<LabelPlace, string>> = {
  above: "Level, above its middle",
  below: "Level, below its middle",
  left: "Level, left of its middle",
  right: "Level, right of its middle",
  center: "Level, on its middle",
};

const placeText = (place: LabelPlace, family: GeometryFamily) =>
  (family === "line" ? LEVEL_TEXT[place] : undefined) ?? PLACE_TEXT[place];

/** What the place is counted from, where the geometry doesn't say it by itself. */
function placeHelp(family: GeometryFamily, place: LabelPlace): string | undefined {
  if (family === "polygon") return "Around a point well inside the shape.";
  if (family === "geometry")
    return "Around a point, a point well inside a shape, or the start of a line.";
  if (family === "line")
    return place.startsWith("line")
      ? "Repeated along a long line. One shorter than its label has none."
      : "Once on each line. One shorter than its label has none.";
  return undefined;
}

/** What the distance is counted from. */
function distanceHelp(family: GeometryFamily, drawing: Drawing, place: LabelPlace): string {
  if (family === "polygon") return "From that point.";
  if (drawing.mark === "none")
    return family === "line"
      ? "From the line itself: this drawing draws labels only."
      : "From the point itself: this drawing draws labels only, and knows nothing of another's circles.";
  if (family === "line")
    return sizeOf(drawing) && place.startsWith("line")
      ? "From the edge of the widest line."
      : "From the line's edge, however wide it is drawn.";
  return usesIcon(drawing)
    ? "From about the icon's edge."
    : "From the circle's edge, however large it is drawn.";
}

/** Settings that are not in view until the folded part is open. */
const usesMore = (label: LabelSettings) =>
  Boolean(
    label.secondAttribute ||
      label.capitals ||
      label.letterSpacing ||
      label.overlap ||
      label.sortAttribute,
  );

export function LabelEditor({
  layer,
  family,
  model,
  fonts,
  set,
}: {
  layer: Layer;
  family: GeometryFamily;
  model: Drawing;
  /** The fonts of the map behind the preview, or the bundled ones until it has loaded. */
  fonts: string[];
  set: (change: Partial<Omit<Drawing, "id">>) => void;
}) {
  const disabled = useContext(EditorDisabled);
  const { label } = model;
  const usable = labelAttributes(layer);
  return (
    <div className="space-y-3">
      <Checkbox
        label="Show labels"
        checked={label !== null}
        disabled={disabled || (usable.length === 0 && label === null)}
        onCheckedChange={(checked) =>
          set({ label: checked ? newLabel(layer, family, model) : null })
        }
      />
      {usable.length === 0 && (
        <p className="text-xs text-neutral-500">The layer has no attributes to label with.</p>
      )}
      {label && (
        <LabelFields
          layer={layer}
          family={family}
          drawing={model}
          label={label}
          fonts={fonts}
          onChange={(next) => set({ label: next })}
        />
      )}
    </div>
  );
}

function LabelFields({
  layer,
  family,
  drawing,
  label,
  fonts,
  onChange,
}: {
  layer: Layer;
  family: GeometryFamily;
  drawing: Drawing;
  label: LabelSettings;
  fonts: string[];
  onChange: (label: LabelSettings) => void;
}) {
  const disabled = useContext(EditorDisabled);
  const change = (part: Partial<LabelSettings>) => onChange({ ...label, ...part });
  /** Without the keys that say nothing, so that a plain label is stored as a plain one. */
  const drop = (...keys: (keyof LabelSettings)[]) =>
    onChange(
      Object.fromEntries(
        Object.entries(label).filter(([key]) => !keys.includes(key as keyof LabelSettings)),
      ) as unknown as LabelSettings,
    );

  const names = labelAttributes(layer).map((attribute) => attribute.name);
  const option = (name: string) => ({ value: name, label: fieldOption(layer, name) });
  // One that draws nothing, as the feature id, is only listed where a style already has it.
  const kept = (name: string | undefined, listed: string[]) =>
    (name && !listed.includes(name) && layer.attributes.some((item) => item.name === name)
      ? [name, ...listed]
      : listed
    ).map(option);
  const numbers = sizeAttributes(layer).map((attribute) => attribute.name);

  const place = placeOf(label, family);
  const distance = distanceOf(label, drawing, family);
  const setPlace = (next: LabelPlace) => {
    // The usual place of a line's or a polygon's label is stored as none.
    if (next === (family === "line" ? "line" : family === "point" ? null : "center"))
      drop("place", "distance");
    else if (!hasDistance(next)) {
      const { distance: _gone, ...rest } = label;
      onChange({ ...rest, place: next });
    } else change({ place: next, distance: hasDistance(place) ? distance : 4 });
  };
  const grows = drawing.mark === "shape" && (sizeOf(drawing) ?? zoomOf(drawing)) !== null;

  return (
    <>
      <div className="grid gap-4 @sm:grid-cols-2">
        <SelectField
          disabled={disabled}
          label="Label attribute"
          value={label.attribute}
          error={goneField(layer, label.attribute)}
          options={kept(label.attribute, names)}
          onChange={(event) => change({ attribute: event.target.value })}
        />
        <SelectField
          disabled={disabled}
          label="Font"
          value={label.font}
          description={
            fonts.includes(label.font)
              ? undefined
              : "The map shown here may not have this font. If the labels are missing, choose another."
          }
          options={[...new Set([label.font, ...fonts])].map((font) => ({
            value: font,
            label: font,
          }))}
          onChange={(event) => change({ font: event.target.value })}
        />
        <SelectField
          disabled={disabled}
          label="Label place"
          value={place}
          description={placeHelp(family, place)}
          options={placesFor(family).map((item) => ({
            value: item,
            label: placeText(item, family),
          }))}
          onChange={(event) => setPlace(event.target.value as LabelPlace)}
        />
        {hasDistance(place) && (
          <div className="space-y-1">
            <NumberField
              label="Distance (px)"
              value={distance}
              min={0}
              max={MAX_DISTANCE}
              step={1}
              onChange={(next) => change({ place, distance: next })}
            />
            <p className="text-xs text-neutral-500">{distanceHelp(family, drawing, place)}</p>
          </div>
        )}
        <NumberField
          label="Text size (px)"
          value={label.size}
          min={6}
          max={48}
          step={1}
          onChange={(size) => change({ size })}
        />
        <ColorField
          label="Text colour"
          value={label.color}
          onChange={(color) => change({ color })}
        />
      </div>
      {isFromMiddle(label, family) && grows && (
        <div className="space-y-2">
          <p className="text-xs text-amber-800">
            This label stands at one distance from the point, so a larger circle runs under it.
          </p>
          <Button disabled={disabled} onClick={() => change({ place: "below", distance: 4 })}>
            Keep it off the circle
          </Button>
        </div>
      )}
      <Collapsible
        summary="More for labels"
        // Someone who can't change the style can't open it either, inside the disabled fieldset.
        defaultOpen={usesMore(label) || disabled}
        triggerClassName="text-sm"
      >
        <div className="space-y-4 pt-1">
          <div className="grid gap-4 @sm:grid-cols-2">
            <SelectField
              disabled={disabled}
              label="Second line"
              value={label.secondAttribute ?? ""}
              error={goneField(layer, label.secondAttribute)}
              description={
                place.startsWith("line")
                  ? "Smaller, and after the first on the same line, where the text runs along it."
                  : "Smaller, under the first. Left out where the value is empty."
              }
              options={[{ value: "", label: "None" }, ...kept(label.secondAttribute, names)]}
              onChange={(event) =>
                event.target.value
                  ? change({ secondAttribute: event.target.value })
                  : drop("secondAttribute")
              }
            />
            <NumberField
              label="Letter spacing (× text size)"
              value={label.letterSpacing ?? 0}
              min={0}
              max={MAX_LETTER_SPACING}
              step={0.05}
              onChange={(next) => (next ? change({ letterSpacing: next }) : drop("letterSpacing"))}
            />
            <ColorField
              label="Halo colour"
              value={label.haloColor}
              onChange={(haloColor) => change({ haloColor })}
            />
            <NumberField
              label="Halo width (px)"
              value={label.haloWidth}
              min={0}
              max={10}
              step={0.5}
              onChange={(haloWidth) => change({ haloWidth })}
            />
          </div>
          <Checkbox
            label="Capitals"
            description="Scripts without capitals stay as they are."
            checked={label.capitals === true}
            disabled={disabled}
            onCheckedChange={(checked) => (checked ? change({ capitals: true }) : drop("capitals"))}
          />
          <Checkbox
            label="May overlap others"
            description="Draws every label. Otherwise one without room is left out until there is."
            checked={label.overlap === true}
            disabled={disabled}
            onCheckedChange={(checked) => (checked ? change({ overlap: true }) : drop("overlap"))}
          />
          <div className="space-y-2">
            <SelectField
              disabled={disabled || (numbers.length === 0 && !label.sortAttribute)}
              label={label.overlap ? "Which label is on top" : "Which label wins"}
              value={label.sortAttribute ?? ""}
              error={goneField(layer, label.sortAttribute)}
              description={
                numbers.length === 0
                  ? "Needs a numeric attribute."
                  : label.overlap
                    ? "Where labels overlap. One without a value is under the others."
                    : "Where there is no room for all. One without a value gives way first."
              }
              options={[{ value: "", label: "No order" }, ...kept(label.sortAttribute, numbers)]}
              onChange={(event) =>
                event.target.value
                  ? change({ sortAttribute: event.target.value })
                  : drop("sortAttribute", "sortOrder")
              }
            />
            {label.sortAttribute && (
              <RadioGroup
                aria-label="Order of labels"
                value={label.sortOrder ?? "largest"}
                disabled={disabled}
                onValueChange={(next) =>
                  next === "smallest" ? change({ sortOrder: "smallest" }) : drop("sortOrder")
                }
                className="flex flex-wrap gap-x-6 gap-y-2"
              >
                <Radio value="largest" label="Largest first" />
                <Radio value="smallest" label="Smallest first" />
              </RadioGroup>
            )}
          </div>
        </div>
      </Collapsible>
    </>
  );
}
