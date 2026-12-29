/**
 * The recipe editor (D-253): the layer to start with, the steps in order, and what
 * comes out. Each step says in one line what it does, and a problem is shown beside the
 * step it is about. What was entered stays, whatever is wrong with it.
 */
import {
  geometryFamily,
  RECIPE_LIMITS,
  type RecipeMeasure,
  type RecipeRelation,
} from "@karta/job-types/recipe";
import { attributeKind } from "@karta/job-types/row-rule";
import type { ToolManifest } from "@karta/job-types/tool";
import { type ReactNode, type RefObject, useEffect, useId, useRef, useState } from "react";
import { LuArrowDown, LuArrowUp, LuPlus, LuTrash2 } from "react-icons/lu";
import type { Layer, LayerAttribute } from "../api/types.ts";
import { fieldOption } from "../layers/fieldText.ts";
import { Card } from "../layers/shared.tsx";
import { RuleBuilder } from "../permissions/RuleBuilder.tsx";
import { newRule } from "../permissions/ruleDraft.ts";
import {
  Badge,
  Button,
  Checkbox,
  Fieldset,
  IconButton,
  Input,
  MultiSelectField,
  NumberField,
  Select,
  SelectField,
  type SelectOption,
  TextField,
} from "../ui/index.tsx";
import { useReorder } from "../ui/useReorder.ts";
import {
  type AddedDraft,
  fieldsFor,
  fieldsOf,
  insertStep,
  isCategorical,
  type LayersById,
  type Manifests,
  moveStep,
  newAdded,
  newStep,
  type ReadDraft,
  type ReadStep,
  type RecipeDraft,
  ruleFits,
  type StepDraft,
  stepsFor,
  toolFits,
  toolOf,
  type Unit,
  usesDistance,
  usesLayer,
  usesRelation,
  usesWhere,
} from "./draft.ts";
import { layerOptions } from "./layerOptions.ts";
import { StepName, StepPicker, TOOL_ICON } from "./StepPicker.tsx";
import { LabelledNumber, ToolForm } from "./ToolForm.tsx";
import { TOOLS, type Tool } from "./words.ts";

/** How a feature lies to one of the other layer, after "that are". */
const RELATIONS: { value: RecipeRelation; label: string }[] = [
  { value: "near", label: "near, within a distance" },
  { value: "intersects", label: "touching or overlapping" },
  { value: "within", label: "completely inside" },
  { value: "contains", label: "completely around" },
];

const JOIN_OPS: SelectOption<AddedDraft["op"]>[] = [
  { value: "take", label: "Value of" },
  { value: "count", label: "Count" },
  { value: "sum", label: "Sum of" },
  { value: "avg", label: "Average of" },
  { value: "min", label: "Lowest" },
  { value: "max", label: "Highest" },
];

const RASTER_OPS: SelectOption<AddedDraft["op"]>[] = [
  { value: "mean", label: "Average" },
  { value: "min", label: "Lowest" },
  { value: "max", label: "Highest" },
  { value: "sum", label: "Sum" },
];

/** An installed tool goes by its title. */
const labelOf = (step: StepDraft | undefined, manifests: Manifests) =>
  !step
    ? ""
    : step.tool === "custom"
      ? (toolOf(manifests, step.name)?.title ?? step.name)
      : TOOLS[step.tool].label;

export interface RecipeEditorProps {
  draft: RecipeDraft;
  read: ReadDraft;
  onChange: (draft: RecipeDraft) => void;
  /** The layers a recipe can use, by title. */
  layers: readonly Layer[];
  byId: LayersById;
  /** The installed tools; without one, nothing is said about tools. */
  manifests: Manifests;
  /** Another way to begin, beside "Start with". */
  startAction?: ReactNode;
  /** Say what is not filled in, once the person has tried to go on. */
  showMissing: boolean;
}

export function RecipeEditor({
  draft,
  read,
  onChange,
  layers,
  byId,
  manifests,
  startAction,
  showMissing,
}: RecipeEditorProps) {
  /** Where the next step goes while one is chosen; the list is open by itself when there is none. */
  const [adding, setAdding] = useState<number | null>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const reorder = useReorder<HTMLOListElement>({
    ids: draft.steps.map((step) => step.id),
    titleOf: (id) =>
      labelOf(
        draft.steps.find((step) => step.id === id),
        manifests,
      ),
    onMove: (id, to) => onChange(moveStep(draft, id, to)),
  });

  // A new step takes the focus, so that the keyboard goes on in it.
  useEffect(() => {
    if (!focus) return;
    reorder.listRef.current?.querySelector<HTMLElement>(`[data-handle="${focus}"]`)?.focus();
    setFocus(null);
  }, [focus, reorder.listRef]);

  const source = byId.get(draft.source);
  const full = draft.steps.length >= RECIPE_LIMITS.steps;

  const fitting = (at: number) => ({
    steps: stepsFor(draft, read, at),
    tools: [...manifests.values()].filter(
      (manifest) => typeof manifest === "object" && toolFits(manifest, draft, read, at),
    ) as ToolManifest[],
  });
  const fitsNone = (at: number) => {
    const { steps, tools } = fitting(at);
    return steps.length + tools.length === 0;
  };
  function add(at: number, tool: Tool, name?: string) {
    const before = read.steps[at]?.before ?? read.result;
    const step = newStep(tool, before, name);
    onChange(insertStep(draft, at, step));
    setAdding(null);
    setFocus(step.id);
  }
  const change = (id: string, update: Partial<StepDraft>) =>
    onChange({
      ...draft,
      steps: draft.steps.map((step) => (step.id === id ? { ...step, ...update } : step)),
    });
  const picker = (at: number, cancel: boolean) => (
    <StepPicker
      {...fitting(at)}
      onPick={(tool, name) => add(at, tool, name)}
      onCancel={
        cancel
          ? () => {
              setAdding(null);
              addRef.current?.focus();
            }
          : undefined
      }
    />
  );

  return (
    <div className="space-y-6">
      <Card
        title="Start with"
        description="The layer that the new one is made from. It isn't changed."
        actions={startAction}
      >
        <SelectField
          label="Layer"
          className="max-w-xl"
          value={draft.source}
          placeholder="Choose a layer"
          options={layerOptions(
            layers.filter((layer) => !isCategorical(layer)),
            draft.source,
            byId,
          )}
          error={draft.source || showMissing ? read.problems.source[0] : undefined}
          description="Points, lines, areas, or a raster of values such as heights, that you may export whole. Remote layers, pictures and layers with a row rule can't be used."
          onValueChange={(next) => onChange({ ...draft, source: next })}
        />
      </Card>
      {(source || draft.steps.length > 0) && (
        <Card
          title="Steps"
          description="What happens to it, in this order. Each step works on the result of the one before."
        >
          {draft.steps.length > 0 && (
            <ol ref={reorder.listRef} aria-label="Steps">
              {draft.steps.map((step, index) => {
                const shown = read.steps[index];
                return (
                  shown && (
                    <li key={step.id}>
                      {index > 0 &&
                        (adding === index ? (
                          <div className="py-3">{picker(index, true)}</div>
                        ) : (
                          <Between
                            label={`Add a step between ${index} and ${index + 1}`}
                            disabled={full || fitsNone(index)}
                            onClick={() => setAdding(index)}
                          />
                        ))}
                      <StepCard
                        number={index + 1}
                        last={index === draft.steps.length - 1}
                        step={step}
                        read={shown}
                        source={source}
                        before={draft.steps[index - 1]}
                        layers={layers}
                        byId={byId}
                        manifests={manifests}
                        showMissing={showMissing}
                        onChange={(update) => change(step.id, update)}
                        onMove={(by) => reorder.move(step.id, index + by)}
                        onRemove={() => {
                          onChange({
                            ...draft,
                            steps: draft.steps.filter((item) => item !== step),
                          });
                          setAdding(null);
                          const next = draft.steps[index + 1] ?? draft.steps[index - 1];
                          if (next) setFocus(next.id);
                        }}
                      />
                    </li>
                  )
                );
              })}
            </ol>
          )}
          <p aria-live="polite" className="sr-only">
            {reorder.announcement}
          </p>
          <div className={draft.steps.length > 0 ? "mt-4" : undefined}>
            {draft.steps.length === 0 || adding === draft.steps.length ? (
              picker(draft.steps.length, draft.steps.length > 0)
            ) : (
              <Button ref={addRef} disabled={full} onClick={() => setAdding(draft.steps.length)}>
                <LuPlus className="size-4" aria-hidden />
                Add step
              </Button>
            )}
            {full && (
              <p className="mt-2 text-xs text-neutral-500">
                A recipe has at most {RECIPE_LIMITS.steps} steps.
              </p>
            )}
            {read.goOn && draft.steps.length > 0 && !showMissing && (
              <p className="mt-2 text-xs text-neutral-600">{read.goOn}</p>
            )}
            {[...(read.goOn && showMissing ? [read.goOn] : []), ...read.problems.whole].map(
              (message) => (
                <p key={message} role="alert" className="mt-2 text-sm text-red-600">
                  {message}
                </p>
              ),
            )}
          </div>
        </Card>
      )}
    </div>
  );
}

/** The line from one step to the next, with a button on it. */
function Between({
  label,
  disabled,
  onClick,
}: {
  label: string;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <div className="flex h-9 items-center pl-3">
      <div className="relative flex h-full w-6 items-center justify-center">
        <span aria-hidden className="absolute inset-y-0 left-1/2 w-px bg-neutral-200" />
        <IconButton
          label={label}
          disabled={disabled}
          onClick={onClick}
          className="relative border border-neutral-200 bg-surface p-0.5!"
        >
          <LuPlus className="size-3.5" aria-hidden />
        </IconButton>
      </div>
    </div>
  );
}

function StepCard({
  number,
  last,
  step,
  read,
  source,
  before,
  layers,
  byId,
  manifests,
  showMissing,
  onChange,
  onMove,
  onRemove,
}: {
  number: number;
  last: boolean;
  step: StepDraft;
  read: ReadStep;
  source: Layer | undefined;
  /** The step before it. */
  before: StepDraft | undefined;
  layers: readonly Layer[];
  byId: LayersById;
  manifests: Manifests;
  showMissing: boolean;
  onChange: (update: Partial<StepDraft>) => void;
  onMove: (by: -1 | 1) => void;
  onRemove: () => void;
}) {
  const manifest = step.tool === "custom" ? toolOf(manifests, step.name) : undefined;
  const help = manifest ? manifest.description : TOOLS[step.tool].help;
  const Icon = TOOL_ICON[step.tool];
  const headingId = useId();
  const other = byId.get(step.layer);
  const errors = showMissing ? { ...read.missing, ...read.wrong } : read.wrong;
  const added = {
    ...(showMissing ? read.missing.added : undefined),
    ...read.wrong.added,
  };

  // Only areas can cut something, or be all around it.
  const others = layers.filter((layer) => {
    if (step.tool === "zonal") return layer.kind === "raster" && !isCategorical(layer);
    if (layer.kind === "raster") return false;
    if (step.tool !== "clip" && step.tool !== "erase") return true;
    return (geometryFamily(layer.geometryType) ?? "polygon") === "polygon";
  });

  return (
    <section
      aria-labelledby={headingId}
      className="rounded-md border border-neutral-200 p-3 sm:p-4"
      onKeyDown={(event) => {
        if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
        if ((event.target as HTMLElement).closest("input, select, textarea, [role=combobox]"))
          return;
        event.preventDefault();
        onMove(event.key === "ArrowUp" ? -1 : 1);
      }}
    >
      <div className="flex items-start gap-3">
        <span
          aria-hidden
          className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-neutral-100 text-xs font-medium text-neutral-700 tabular-nums"
        >
          {number}
        </span>
        <div className="min-w-0 flex-1">
          <h3
            id={headingId}
            data-handle={step.id}
            tabIndex={-1}
            className="rounded text-sm font-medium break-words text-neutral-900 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-600"
          >
            <span className="sr-only">Step {number}: </span>
            {step.tool === "custom" ? labelOf(step, manifests) : <StepName tool={step.tool} />}
            <Icon
              className="mx-2 hidden size-4 align-[-0.2em] text-neutral-500 sm:inline"
              aria-hidden
            />
            {step.tool === "custom" && <Badge>Experimental</Badge>}
          </h3>
          {help && <p className="text-xs break-words text-neutral-600">{help}</p>}
        </div>
        <div className="flex shrink-0">
          <IconButton
            label={`Move step ${number} up`}
            disabled={number === 1}
            onClick={() => onMove(-1)}
          >
            <LuArrowUp className="size-4" aria-hidden />
          </IconButton>
          <IconButton label={`Move step ${number} down`} disabled={last} onClick={() => onMove(1)}>
            <LuArrowDown className="size-4" aria-hidden />
          </IconButton>
          <IconButton label={`Remove step ${number}`} onClick={onRemove}>
            <LuTrash2 className="size-4" aria-hidden />
          </IconButton>
        </div>
      </div>
      <div className="mt-3 space-y-3 sm:pl-9">
        {step.tool === "slope" && (
          <SelectField
            label="Measured in"
            className="max-w-xs"
            value={step.percent ? "percent" : "degree"}
            options={SLOPE_UNITS}
            onValueChange={(unit) => onChange({ percent: unit === "percent" })}
          />
        )}
        {step.tool === "contours" && (
          <ContourFields
            step={step}
            range={rangeText(source, before)}
            error={errors.values}
            onChange={onChange}
          />
        )}
        {manifest && (
          <ToolForm
            manifest={manifest}
            step={step}
            fields={read.before.fields}
            optionOf={(field) => (source ? fieldOption(source, field) : field)}
            layers={layers}
            byId={byId}
            errors={errors}
            onChange={onChange}
          />
        )}
        {(usesRelation(step.tool) || usesDistance(step)) && (
          <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-3 sm:grid-cols-2">
            {usesRelation(step.tool) && (
              <SelectField
                label={step.tool === "select" ? "Keep the features that are" : "Look for features"}
                value={step.relation}
                options={step.tool === "select" ? RELATIONS : JOIN_RELATIONS}
                onValueChange={(relation) => onChange({ relation })}
              />
            )}
            {usesDistance(step) && (
              <DistanceField
                value={step.distance}
                unit={step.unit}
                error={errors.distance}
                onChange={onChange}
              />
            )}
          </div>
        )}
        {usesLayer(step.tool) && (
          <SelectField
            label={OTHER_LABEL[step.tool] ?? "Layer"}
            className="max-w-xl"
            value={step.layer}
            placeholder="Choose a layer"
            options={layerOptions(others, step.layer, byId)}
            error={errors.layer}
            description={
              step.tool === "zonal" && others.length === 0
                ? "You have no raster of values that you may export. Upload one first."
                : undefined
            }
            onValueChange={(layer) => {
              // What was said of the old layer's fields means nothing in the new one.
              const next = byId.get(layer);
              const names = new Set(next ? fieldsOf(next).map((field) => field.name) : []);
              onChange({
                layer,
                ...(step.where && next && step.tool !== "filter"
                  ? {
                      where: ruleFits(step.where, fieldsOf(next))
                        ? step.where
                        : newRule(fieldsOf(next)),
                    }
                  : {}),
                added: step.added.map((item) =>
                  item.field && !names.has(item.field) ? { ...item, field: "" } : item,
                ),
              });
            }}
          />
        )}
        {step.tool === "zonal" && (
          <SelectField
            label="Measure"
            className="max-w-xl"
            value={step.measure}
            options={MEASURES}
            onValueChange={(measure) => onChange({ measure })}
          />
        )}
        {step.tool === "select" && (
          <Checkbox
            label="Turn it around: keep all the others"
            checked={step.others}
            onCheckedChange={(others) => onChange({ others })}
          />
        )}
        {step.tool === "filter" && source && step.where && (
          <RuleBuilder
            slug={source.slug}
            attributes={read.before.fields}
            optionOf={(attribute) => fieldOption(source, attribute.name)}
            value={step.where}
            errors={showMissing ? (read.rule?.errors ?? NO_ERRORS) : typedErrors(read)}
            onChange={(where) => onChange({ where })}
          />
        )}
        {step.tool === "dissolve" && (
          <MultiSelectField
            label="Merge features with the same"
            className="max-w-xl"
            description="Choose none to merge everything into one feature."
            value={step.by}
            max={10}
            placeholder="Choose fields"
            options={mergeable(read.before.fields).map((field) => ({
              value: field.name,
              label: source ? fieldOption(source, field.name) : field.name,
            }))}
            onValueChange={(by) => onChange({ by })}
          />
        )}
        {(step.tool === "dissolve" ||
          (other && (step.tool === "join" || step.tool === "zonal"))) && (
          <AddedFields
            items={step.added}
            names={read.names}
            errors={added}
            layer={step.tool === "join" ? other : source}
            fields={step.tool === "join" && other ? fieldsOf(other) : read.before.fields}
            tool={step.tool}
            onChange={(items) => onChange({ added: items })}
          />
        )}
        {usesWhere(step.tool) && other && (
          <>
            <Checkbox
              label={`Use only some features of ${other.title}`}
              checked={step.where !== null}
              onCheckedChange={(some) =>
                onChange({ where: some ? newRule(fieldsOf(other)) : null })
              }
            />
            {step.where && (
              <RuleBuilder
                slug={other.slug}
                attributes={fieldsOf(other)}
                optionOf={(attribute) => fieldOption(other, attribute.name)}
                value={step.where}
                errors={showMissing ? (read.rule?.errors ?? NO_ERRORS) : typedErrors(read)}
                onChange={(where) => onChange({ where })}
              />
            )}
          </>
        )}
        {errors.step && (
          <ul role="alert" className="space-y-1 text-sm text-red-600">
            {errors.step.map((message) => (
              <li key={message}>{message}</li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

/** Features aren't merged by a value that can't be compared. */
const mergeable = (fields: readonly LayerAttribute[]) =>
  fields.filter((field) => attributeKind(field.type) !== "other");

const NO_ERRORS = new Map<string, string[]>();

/** Problems of values that were typed: a condition that is still empty isn't a mistake yet. */
function typedErrors({ rule, unfilled }: ReadStep): Map<string, string[]> {
  if (!rule) return NO_ERRORS;
  return new Map([...rule.errors].filter(([id]) => !unfilled.has(id)));
}

const SLOPE_UNITS: SelectOption<"degree" | "percent">[] = [
  { value: "degree", label: "Degrees" },
  { value: "percent", label: "Percent" },
];

const MEASURES: SelectOption<RecipeMeasure>[] = [
  { value: "value", label: "Its values" },
  { value: "slope_degree", label: "Steepness in degrees, from its heights" },
  { value: "slope_percent", label: "Steepness in percent, from its heights" },
];

/** What values there are to choose from: the raster's own, or how steep it can be. */
function rangeText(source: Layer | undefined, before: StepDraft | undefined): string {
  if (before?.tool === "slope") {
    return before.percent
      ? "Level ground is 0 percent, a slope of 45 degrees is 100."
      : "Level ground is 0 degrees, a wall is 90.";
  }
  const range = source?.raster?.statistics;
  const text = (value: number) => value.toLocaleString("en", { maximumSignificantDigits: 4 });
  return range ? `This raster has values from ${text(range.min)} to ${text(range.max)}.` : "";
}

/** What a raster is turned into, and at which values. */
function ContourFields({
  step,
  range,
  error,
  onChange,
}: {
  step: StepDraft;
  range: string;
  error: string | undefined;
  onChange: (update: Partial<StepDraft>) => void;
}) {
  return (
    <>
      <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-3 sm:grid-cols-2">
        <SelectField
          label="Make"
          description={
            step.as === "areas"
              ? "Their edges follow the cells of the raster, like steps. Areas that don't touch are features of their own."
              : "They run smoothly between the cells."
          }
          value={step.as}
          options={[
            { value: "areas", label: "Areas between values" },
            { value: "lines", label: "Lines at values" },
          ]}
          onValueChange={(as) => onChange({ as })}
        />
        <SelectField
          label="Which values"
          value={step.regular ? "regular" : "own"}
          options={[
            { value: "own", label: "The ones I enter" },
            { value: "regular", label: "At equal steps" },
          ]}
          onValueChange={(which) => onChange({ regular: which === "regular" })}
        />
      </div>
      {step.regular ? (
        <LabelledNumber
          label="From one value to the next"
          description={range}
          error={error}
          min={0}
          value={step.interval}
          onChange={(interval) => onChange({ interval })}
        />
      ) : (
        <TextField
          label="Values"
          className="max-w-xl"
          description={
            <>
              From low to high, with commas.
              {step.as === "areas" && " One value gives two parts: below it, and from it up."}
              {range && <span className="block">{range}</span>}
            </>
          }
          placeholder="5, 10, 20"
          autoComplete="off"
          value={step.levels}
          error={error}
          onChange={(event) => onChange({ levels: event.target.value })}
        />
      )}
    </>
  );
}

const OTHER_LABEL: Partial<Record<Tool, string>> = {
  select: "Compared with",
  join: "From the layer",
  zonal: "Raster",
  clip: "Keep what is inside",
  erase: "Cut away what is inside",
};

const JOIN_RELATIONS: typeof RELATIONS = [
  { value: "intersects", label: "touching or overlapping each" },
  { value: "near", label: "within a distance of each" },
  { value: "contains", label: "completely inside each" },
  { value: "within", label: "completely around each" },
];

const UNITS: SelectOption<Unit>[] = [
  { value: "m", label: "m" },
  { value: "km", label: "km" },
];

function DistanceField({
  value,
  unit,
  error,
  onChange,
}: {
  value: number | null;
  unit: Unit;
  error: string | undefined;
  onChange: (update: { distance?: number | null; unit?: Unit }) => void;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium text-neutral-800">
        Distance
      </label>
      <div className="flex gap-2">
        <NumberField
          id={id}
          className="min-w-0 flex-1"
          min={0}
          step={unit === "km" ? 1 : 100}
          value={value}
          invalid={Boolean(error)}
          aria-describedby={error ? `${id}-error` : undefined}
          onValueChange={(distance) => onChange({ distance })}
        />
        <div className="w-20 shrink-0">
          <Select
            aria-label="Unit"
            options={UNITS}
            value={unit}
            onValueChange={(next) => onChange({ unit: next })}
          />
        </div>
      </div>
      {error && (
        <p id={`${id}-error`} className="text-xs text-red-600">
          {error}
        </p>
      )}
    </div>
  );
}

/** The fields that a step adds: what of, and the name in the result. */
function AddedFields({
  items,
  names,
  errors,
  layer,
  fields,
  tool,
  onChange,
}: {
  items: AddedDraft[];
  names: Record<string, string>;
  errors: Record<string, string>;
  /** For the fields' labels. */
  layer: Layer | undefined;
  fields: readonly LayerAttribute[];
  tool: Tool;
  onChange: (items: AddedDraft[]) => void;
}) {
  const id = useId();
  const join = tool === "join";
  const zonal = tool === "zonal";
  const ops = zonal ? RASTER_OPS : join ? JOIN_OPS : JOIN_OPS.filter((op) => op.value !== "take");
  /** Of a raster, the first number that isn't there yet. */
  const nextOp = () =>
    zonal
      ? (RASTER_OPS.find(({ value }) => !items.some((item) => item.op === value))?.value ?? "mean")
      : join
        ? "take"
        : "count";
  const addRef = useRef<HTMLButtonElement>(null);
  const set = (item: AddedDraft, update: Partial<AddedDraft>) =>
    onChange(items.map((other) => (other === item ? { ...item, ...update } : other)));
  return (
    <Fieldset
      className="space-y-2"
      legend={join ? "Fields to add" : "Numbers to add"}
      aria-describedby={`${id}-help`}
    >
      <p id={`${id}-help`} className="text-xs text-neutral-500">
        {join
          ? "A value comes from one feature: the one that overlaps most, or else the nearest. A count, sum or average is over all of them."
          : zonal
            ? "Worked out over the cells whose centre is in the area. An area too small for one gets no number."
            : "Worked out over the features that become one. Other fields are left out."}
      </p>
      {items.length > 0 && (
        <ul className="space-y-2">
          {items.map((item, index) => {
            const error = errors[item.id];
            const place = `field ${index + 1}`;
            const errorId = `${id}-${item.id}`;
            return (
              <li key={item.id}>
                <div className="flex items-start gap-2">
                  <div className="grid min-w-0 flex-1 gap-2 sm:grid-cols-3">
                    <Select<AddedDraft["op"]>
                      aria-label={`What to add as ${place}`}
                      options={ops}
                      value={item.op}
                      onValueChange={(op) => {
                        const fits = fieldsFor(op, fields).some((f) => f.name === item.field);
                        set(item, { op, ...(!fits && { field: "" }) });
                      }}
                    />
                    {item.op !== "count" && !zonal && (
                      <Select
                        aria-label={`From which field, ${place}`}
                        placeholder="Choose a field"
                        invalid={error !== undefined && !item.field}
                        options={fieldsFor(item.op, fields).map((field) => ({
                          value: field.name,
                          label: layer ? fieldOption(layer, field.name) : field.name,
                        }))}
                        value={item.field}
                        onValueChange={(field) => set(item, { field })}
                      />
                    )}
                    <Input
                      aria-label={`Name of ${place}`}
                      placeholder="Name"
                      autoComplete="off"
                      spellCheck={false}
                      maxLength={63}
                      value={names[item.id] ?? ""}
                      aria-invalid={error ? true : undefined}
                      aria-describedby={error ? errorId : undefined}
                      onChange={(event) => set(item, { as: event.target.value })}
                      className={item.op === "count" || zonal ? "sm:col-span-2" : undefined}
                    />
                  </div>
                  <IconButton
                    label={`Remove ${place}`}
                    className="mt-0.5"
                    onClick={() => {
                      onChange(items.filter((other) => other !== item));
                      addRef.current?.focus();
                    }}
                  >
                    <LuTrash2 className="size-4" aria-hidden />
                  </IconButton>
                </div>
                {error && (
                  <p id={errorId} role="alert" className="mt-1 text-xs text-red-600">
                    {error}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <AddButton
        buttonRef={addRef}
        disabled={items.length >= (zonal ? RASTER_OPS.length : RECIPE_LIMITS.stats)}
        onClick={() => onChange([...items, newAdded(nextOp())])}
      >
        {join ? "Add field" : "Add number"}
      </AddButton>
    </Fieldset>
  );
}

function AddButton({
  buttonRef,
  disabled,
  onClick,
  children,
}: {
  buttonRef: RefObject<HTMLButtonElement | null>;
  disabled: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Button ref={buttonRef} disabled={disabled} onClick={onClick} className="px-2! py-1! text-xs!">
      <LuPlus className="size-3.5" aria-hidden />
      {children}
    </Button>
  );
}
