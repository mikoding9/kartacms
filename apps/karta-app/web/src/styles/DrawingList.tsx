/**
 * The drawings of a style in the visual form (D-229): the list, where one is
 * chosen, added, copied, removed, moved and hidden while working; and the
 * settings a drawing has beside what it draws: its name, which features, from
 * which zoom, and whether it is in the legend.
 *
 * The list is shown for a style with two drawings or more. A style with one
 * has "Add a drawing" and nothing else of this.
 */
import { mapFilterExpression } from "@karta/job-types/map-filter";
import { describeRowRule, type RowRule } from "@karta/job-types/row-rule";
import { useId, useMemo, useState } from "react";
import {
  LuArrowDown,
  LuArrowUp,
  LuCopy,
  LuEye,
  LuEyeOff,
  LuFilter,
  LuGripVertical,
  LuPlus,
  LuTrash2,
  LuTriangleAlert,
} from "react-icons/lu";
import type { Layer } from "../api/types.ts";
import { ruleAttributes } from "../layers/filters.ts";
import { RuleFilterDialog } from "../layers/RuleFilterDialog.tsx";
import {
  Button,
  IconButton,
  NumberField,
  Radio,
  RadioGroup,
  Switch,
  TextField,
  Toggle,
  Tooltip,
} from "../ui/index.tsx";
import { useReorder } from "../ui/useReorder.ts";
import { startHeat } from "./heatStart.ts";
import { MarkCards } from "./MarkEditors.tsx";
import {
  canAddDrawing,
  type Drawing,
  type EditorModel,
  geometryFamily,
  MAX_DRAWING_NAME,
  MAX_DRAWINGS,
  missingFields,
  shownName,
  spokenNames,
} from "./model.ts";
import { TiltPreview, useOutOfZoom } from "./previewTilt.tsx";

const cx = (...parts: (string | false | undefined)[]) => parts.filter(Boolean).join(" ");

/** What "Add a drawing" is for, said where there is one drawing only. */
export const ADD_DRAWING_HELP =
  "Draw the features a second time: a glow under a line, a white edge, a ring around a circle, or names for some of them only.";
/** Where a new drawing goes, and what to do with it. */
export const NEW_DRAWING_HELP =
  "The new drawing is on top. Move it down to draw it under the others, for a glow or an edge.";
export const FULL_HELP = `A style has ${MAX_DRAWINGS} drawings at most.`;

/** On the button that chooses a drawing in the list, and on "Add a drawing": where the focus goes. */
export const NAME_BUTTON = "data-drawing-name";
export const ADD_BUTTON = "data-add-drawing";

export function AddDrawingButton({
  model,
  disabled,
  onAdd,
}: {
  model: EditorModel;
  disabled: boolean;
  onAdd: () => void;
}) {
  const full = !canAddDrawing(model);
  const button = (
    <Button
      disabled={disabled || full}
      // A full list says why on hover and focus.
      focusableWhenDisabled={full}
      onClick={onAdd}
      {...{ [ADD_BUTTON]: "" }}
    >
      <LuPlus className="size-4" aria-hidden />
      Add a drawing
    </Button>
  );
  return full ? <Tooltip label={FULL_HELP}>{button}</Tooltip> : button;
}

export function DrawingList({
  model,
  chosen,
  hidden,
  fields,
  disabled,
  onChoose,
  onAdd,
  onDuplicate,
  onRemove,
  onMove,
  onHide,
}: {
  model: EditorModel;
  /** The id of the drawing the form edits. */
  chosen: string;
  /** The drawings hidden on the preview. */
  hidden: ReadonlySet<string>;
  /** The layer's fields, to mark a drawing that names one it no longer has; null where they aren't known. */
  fields: readonly { name: string }[] | null;
  disabled: boolean;
  onChoose: (id: string) => void;
  onAdd: () => void;
  onDuplicate: (id: string) => void;
  onRemove: (id: string) => void;
  /** To a place in the list, counted from the top. */
  onMove: (id: string, to: number) => void;
  /** Absent where there is no preview to hide a drawing on. */
  onHide?: ((id: string, hide: boolean) => void) | undefined;
}) {
  const headingId = useId();
  const helpId = useId();
  const fullId = useId();
  const noteId = useId();
  const { drawings } = model;
  const outOfZoom = useOutOfZoom(drawings);
  // What the controls are called: two drawings of one name are told apart by their place.
  const spoken = spokenNames(model);
  const reorder = useReorder<HTMLOListElement>({
    ids: drawings.map((drawing) => drawing.id),
    titleOf: (id) => spoken.get(id) ?? id,
    onMove,
  });
  const full = !canAddDrawing(model);
  return (
    <section
      aria-labelledby={headingId}
      className="space-y-3 rounded-lg border border-neutral-200 bg-surface p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={headingId} className="text-sm font-semibold text-neutral-900">
          Drawings
        </h3>
        <AddDrawingButton model={model} disabled={disabled} onAdd={onAdd} />
      </div>
      <p id={helpId} className="text-xs text-neutral-500">
        Each drawing draws the layer's features once. The first in the list is drawn on top, and
        labels are always above. {NEW_DRAWING_HELP} Drag a row by its handle, or use the arrows, to
        change the order.
      </p>
      {full && (
        <p id={fullId} className="text-xs text-neutral-500">
          {FULL_HELP}
        </p>
      )}
      <ol
        ref={reorder.listRef}
        aria-label="Drawings, the top one first"
        className="divide-y divide-neutral-100 rounded-md border border-neutral-200"
      >
        {drawings.map((drawing, index) => {
          const name = spoken.get(drawing.id) ?? shownName(drawing);
          const gone = fields ? missingFields(drawing, fields) : [];
          const warning =
            gone.length > 0
              ? `Uses ${gone.map((field) => `“${field}”`).join(", ")}, which the layer no longer has.`
              : null;
          const isOut = outOfZoom.has(drawing.id);
          const isHidden = hidden.has(drawing.id);
          const notes = [
            warning && `${noteId}-gone-${drawing.id}`,
            isOut && `${noteId}-zoom-${drawing.id}`,
          ].filter(Boolean);
          const isChosen = drawing.id === chosen;
          return (
            <li
              key={drawing.id}
              aria-label={name}
              {...(!disabled && reorder.rowProps(drawing.id))}
              className={cx(
                // On a narrow form the buttons have a line of their own, so that the name has room.
                "flex flex-wrap items-center gap-x-1 px-2 py-1.5 @sm:flex-nowrap",
                isChosen ? "bg-primary-50" : "bg-surface",
                reorder.isDropTarget(drawing.id) && "ring-2 ring-primary-500 ring-inset",
                reorder.isDragging(drawing.id) && "opacity-50",
              )}
            >
              <IconButton
                label={`Reorder ${name}`}
                aria-describedby={helpId}
                disabled={disabled}
                {...reorder.handleProps(drawing.id)}
                className="shrink-0 cursor-grab p-1 text-neutral-400 hover:bg-transparent hover:text-neutral-700"
              >
                <LuGripVertical className="size-4" aria-hidden />
              </IconButton>
              <Toggle
                pressed={isChosen}
                onPressedChange={() => onChoose(drawing.id)}
                aria-label={`Edit ${name}`}
                {...(notes.length > 0 && { "aria-describedby": notes.join(" ") })}
                {...{ [NAME_BUTTON]: drawing.id }}
                className={cx(
                  "min-w-0 flex-1 basis-[60%] justify-start text-left @sm:basis-0 data-pressed:bg-transparent data-pressed:font-semibold data-pressed:text-primary-800",
                  isHidden && "text-neutral-400",
                )}
              >
                <span className="min-w-0">
                  <span className="line-clamp-2 [overflow-wrap:anywhere]">
                    {shownName(drawing)}
                  </span>
                  {isOut && (
                    <span
                      id={`${noteId}-zoom-${drawing.id}`}
                      className="block text-xs font-normal text-neutral-500"
                    >
                      Not drawn at this zoom
                    </span>
                  )}
                </span>
                {drawing.filter && (
                  <LuFilter className="size-3.5 shrink-0 text-neutral-400" aria-label="filtered" />
                )}
              </Toggle>
              {warning && (
                <Tooltip label={warning}>
                  <span
                    role="img"
                    aria-label={warning}
                    className="inline-flex shrink-0 p-1 text-amber-600"
                  >
                    <LuTriangleAlert className="size-4" aria-hidden />
                  </span>
                </Tooltip>
              )}
              {warning && (
                // What the drawing's button is described by: a picture's name is not read as a description.
                <span id={`${noteId}-gone-${drawing.id}`} hidden>
                  {warning}
                </span>
              )}
              <div className="flex shrink-0 items-center gap-1 pl-7 @sm:pl-0">
                {onHide && (
                  <IconButton
                    className="p-1"
                    label={isHidden ? `Show ${name} on the preview` : `Hide ${name} on the preview`}
                    aria-pressed={isHidden}
                    onClick={() => onHide(drawing.id, !isHidden)}
                  >
                    {isHidden ? (
                      <LuEyeOff className="size-4" aria-hidden />
                    ) : (
                      <LuEye className="size-4" aria-hidden />
                    )}
                  </IconButton>
                )}
                <IconButton
                  className="p-1"
                  label={`Move ${name} up`}
                  disabled={disabled || index === 0}
                  onClick={() => reorder.move(drawing.id, index - 1)}
                >
                  <LuArrowUp className="size-4" aria-hidden />
                </IconButton>
                <IconButton
                  className="p-1"
                  label={`Move ${name} down`}
                  disabled={disabled || index === drawings.length - 1}
                  onClick={() => reorder.move(drawing.id, index + 1)}
                >
                  <LuArrowDown className="size-4" aria-hidden />
                </IconButton>
                <IconButton
                  className="p-1"
                  label={`Duplicate ${name}`}
                  disabled={disabled || full}
                  {...(full && {
                    tooltip: FULL_HELP,
                    focusableWhenDisabled: true,
                    "aria-describedby": fullId,
                  })}
                  onClick={() => onDuplicate(drawing.id)}
                >
                  <LuCopy className="size-4" aria-hidden />
                </IconButton>
                <IconButton
                  className="p-1"
                  label={`Delete ${name}`}
                  disabled={disabled || drawings.length === 1}
                  onClick={() => onRemove(drawing.id)}
                >
                  <LuTrash2 className="size-4" aria-hidden />
                </IconButton>
              </div>
            </li>
          );
        })}
      </ol>
      <p aria-live="polite" className="sr-only">
        {reorder.announcement}
      </p>
      {hidden.size > 0 && (
        <p className="text-xs text-neutral-500">
          A hidden drawing is hidden on this preview only. It is saved and drawn on maps like the
          others.
        </p>
      )}
    </section>
  );
}

/** A zoom, or empty for no limit. */
function ZoomField({
  label,
  help,
  value,
  disabled,
  onChange,
}: {
  label: string;
  help: string;
  value: number | null;
  disabled: boolean;
  onChange: (value: number | null) => void;
}) {
  const id = useId();
  const helpId = useId();
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium text-neutral-800">
        {label}
      </label>
      <NumberField
        id={id}
        aria-describedby={helpId}
        value={value}
        min={0}
        max={24}
        step={1}
        placeholder="Any"
        disabled={disabled}
        onValueChange={(next) => onChange(next === null ? null : Math.max(0, Math.min(24, next)))}
      />
      <p id={helpId} className="text-xs text-neutral-500">
        {help}
      </p>
    </div>
  );
}

/** What a drawing draws; `short` without the help, for where it is always in view. */
export function MarkChoice({
  layer,
  drawing,
  short = false,
  disabled,
  set,
}: {
  layer: Layer;
  drawing: Drawing;
  short?: boolean;
  disabled: boolean;
  set: (change: Partial<Omit<Drawing, "id">>) => void;
}) {
  return (
    <>
      <RadioGroup
        aria-label="What it draws"
        value={drawing.mark}
        disabled={disabled}
        onValueChange={(mark) =>
          // A new heat map starts with a strength for as many points as the layer has.
          set(mark === "heat" && !drawing.heat ? { mark, heat: startHeat(layer) } : { mark })
        }
        className={short ? "flex flex-wrap gap-x-6 gap-y-2" : "grid gap-2 @md:grid-cols-2"}
      >
        <Radio
          variant={short ? "plain" : "card"}
          value="shape"
          label="The features"
          description={short ? undefined : "Their shapes, and labels if you like."}
        />
        <Radio
          variant={short ? "plain" : "card"}
          value="none"
          label="Only labels"
          description={short ? undefined : "Names for features that another drawing draws."}
        />
        <MarkCards family={geometryFamily(layer.geometryType)} short={short} />
      </RadioGroup>
      {drawing.mark === "raised" && <TiltPreview />}
    </>
  );
}

/**
 * What a drawing has beside its colours and sizes: its name, what it draws,
 * which features, at which zooms, and its place in the legend.
 */
export function DrawingSettings({
  layer,
  drawing,
  several,
  markOutside = false,
  canFilter,
  disabled,
  set,
}: {
  layer: Layer;
  drawing: Drawing;
  /** The style has more than one drawing: a single one needs no name. */
  several: boolean;
  /** "What it draws" is asked elsewhere in the form. */
  markOutside?: boolean;
  /** False for a remote layer, whose attributes aren't known. */
  canFilter: boolean;
  disabled: boolean;
  set: (change: Partial<Omit<Drawing, "id">>) => void;
}) {
  const [filtering, setFiltering] = useState(false);
  const attributes = useMemo(
    () => layer.attributes.filter((attribute) => attribute.name !== layer.geometryColumn),
    [layer],
  );
  const problemOf = (rule: RowRule): string | null => {
    const names = new Set(attributes.map((attribute) => attribute.name));
    const gone = ruleAttributes(rule).filter((name) => !names.has(name));
    if (gone.length > 0) {
      const quoted = gone.map((name) => `“${name}”`).join(", ");
      return `The layer no longer has ${quoted}, so this drawing shows none of its features. Change or remove the filter.`;
    }
    const result = mapFilterExpression(rule, layer);
    return result.ok ? null : result.reason;
  };
  const problem = drawing.filter ? problemOf(drawing.filter) : null;
  const min = drawing.minZoom ?? null;
  const max = drawing.maxZoom ?? null;
  return (
    <div className="space-y-4">
      {several && (
        <TextField
          label="Name"
          description="In the list above, and in the legend where this drawing has a row of its own."
          value={drawing.name}
          maxLength={MAX_DRAWING_NAME}
          disabled={disabled}
          onChange={(event) => set({ name: event.target.value })}
        />
      )}
      {!markOutside && <MarkChoice layer={layer} drawing={drawing} disabled={disabled} set={set} />}
      <div className="space-y-1">
        <p className="text-sm font-medium text-neutral-800">Which features</p>
        <div className="flex flex-wrap items-center gap-2">
          <p className="min-w-0 flex-1 basis-48 text-sm text-neutral-700">
            {drawing.filter ? `Only where ${describeRowRule(drawing.filter)}.` : "All of them."}
          </p>
          <Button disabled={disabled || !canFilter} onClick={() => setFiltering(true)}>
            <LuFilter className="size-4" aria-hidden />
            {drawing.filter ? "Change the filter" : "Only some…"}
          </Button>
          {drawing.filter && (
            <Button disabled={disabled} onClick={() => set({ filter: null })}>
              Draw all
            </Button>
          )}
        </div>
        {!canFilter && !drawing.filter && (
          <p className="text-xs text-neutral-500">
            {layer.sourceType === "remote"
              ? "The fields of a remote layer aren't known, so its drawings can't be filtered."
              : "The layer has no fields to filter by."}
          </p>
        )}
        {problem && (
          <p role="alert" className="text-xs text-red-700">
            {problem}
          </p>
        )}
      </div>
      <div className="space-y-1">
        <div className="grid gap-4 @sm:grid-cols-2">
          <ZoomField
            label="From zoom"
            help="Drawn from this zoom on."
            value={min}
            disabled={disabled}
            onChange={(minZoom) => set({ minZoom })}
          />
          <ZoomField
            label="Until zoom"
            help="Not drawn from this zoom on."
            value={max}
            disabled={disabled}
            onChange={(maxZoom) => set({ maxZoom })}
          />
        </div>
        {min !== null && max !== null && max <= min ? (
          <p className="text-xs text-amber-800">
            The second zoom must be above the first; until then this drawing is never drawn.
          </p>
        ) : (
          <p className="text-xs text-neutral-500">
            Empty for no limit. The preview says which zoom it is at.
          </p>
        )}
      </div>
      <div className="space-y-1">
        <Switch
          label="This drawing in the legend"
          checked={drawing.legend}
          disabled={disabled || drawing.mark === "none"}
          onCheckedChange={(legend) => set({ legend })}
        />
        {drawing.mark === "none" && (
          <p className="text-xs text-neutral-500">
            Labels have no row in the legend, so a drawing of only labels is never in it.
          </p>
        )}
      </div>
      {filtering && (
        <RuleFilterDialog
          title={
            several ? `Which features “${shownName(drawing)}” draws` : "Which features to draw"
          }
          description="Only matching features are drawn by this drawing. This is not a permission: people who can open the layer can still read the others."
          layer={{ attributes: layer.attributes, fields: layer.fields ?? [] }}
          attributes={attributes}
          rule={drawing.filter}
          problemOf={problemOf}
          empty="All features."
          onClose={() => setFiltering(false)}
          onApply={(rule) => {
            set({ filter: rule });
            setFiltering(false);
          }}
        />
      )}
    </div>
  );
}
