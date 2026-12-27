/**
 * The colours of a drawing by a field (D-233): a colour per value, and classes
 * of a number with edges that are worked out or typed, in steps or smooth.
 */
import { type FormEvent, useContext, useEffect, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  LuArrowDownAZ,
  LuArrowUpDown,
  LuPlus,
  LuRefreshCw,
  LuRotateCcw,
  LuX,
} from "react-icons/lu";
import type { Layer } from "../api/types.ts";
import { fieldOptionWithType } from "../layers/fieldText.ts";
import { SelectField } from "../layers/shared.tsx";
import {
  Alert,
  Button,
  Checkbox,
  ColorField,
  IconButton,
  Spinner,
  TextField,
} from "../ui/index.tsx";
import { CategoryOrder } from "./CategoryOrder.tsx";
import {
  addPoint,
  changedByHand,
  classesToAsk,
  MAX_CLASSES,
  MIN_CLASSES,
  pointsOf,
  type Recoloured,
  readPoints,
  readTyped,
  removePoint,
  toOwn,
  withCount,
  withOwnCount,
  withoutHandColors,
  withPoints,
  withRamp,
  withSmooth,
  withStatistics,
} from "./classes.ts";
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
  type Category,
  type CategoryValue,
  categoriesFromValues,
  distinctValues,
  type GraduatedSettings,
  hasRoom,
  isNumericType,
} from "./model.ts";
import { inOrderOf, moved, sortedByValue } from "./sortCategories.ts";
import { useStatsLoader } from "./stats.ts";
import { forgetUnfinished, Unfinished } from "./unfinished.ts";

/** At most this many categories get their own colour; the rest are "other". As many as the server gives. */
export const MAX_CATEGORIES = 50;
/** Longer lists scroll, and can be searched. */
const LONG_LIST = 12;

interface EditorProps<S> {
  layer: Layer;
  settings: S | null;
  disabled: boolean;
  /** Why the chosen field can't be used. */
  gone: string | undefined;
  onChange: (settings: S) => void;
}

/** The categories with the colours that were there before, and for new values ones that none of them has. */
export function keepColors(categories: Category[], before: readonly Category[]): Category[] {
  const known = new Map(before.map(({ value, color }) => [String(value), color]));
  const kept = categories.map(({ value }) => known.get(String(value)));
  const taken = new Set(kept.map((color) => color?.toLowerCase()));
  const free = Array.from({ length: MAX_CATEGORIES }, (_, index) => categoryColor(index)).filter(
    (color) => !taken.has(color),
  );
  return categories.map((category, index) => ({
    ...category,
    color: kept[index] ?? free.shift() ?? category.color,
  }));
}

export function CategorizedEditor({
  layer,
  settings,
  disabled,
  gone,
  onChange,
}: EditorProps<CategorizedSettings>) {
  const { load, loading, error } = useStatsLoader(layer.id);
  /** How many features each value has, and how many have any. */
  const [counts, setCounts] = useState<{ all: number; of: Map<string, number> } | null>(null);
  /** The field's common values, the most frequent first. */
  const [known, setKnown] = useState<CategoryValue[]>([]);
  /** Long texts left no room for all of them. */
  const [cramped, setCramped] = useState(false);
  const [search, setSearch] = useState("");
  /** The list is there to put the values in order, instead of to colour them. */
  const [ordering, setOrdering] = useState(false);
  const [said, setSaid] = useState("");
  const list = useRef<HTMLUListElement>(null);
  const categories = settings?.categories ?? [];
  const others = settings?.others ?? [];
  // What the form has now, for an answer that arrives after another change.
  const latest = useRef(settings);
  latest.current = settings;
  const change = (next: CategorizedSettings) => {
    latest.current = next;
    onChange(next);
  };

  async function choose(attribute: string) {
    const again = settings?.attribute === attribute;
    const base: CategorizedSettings = {
      attribute,
      categories: again ? categories : [],
      otherColor: settings?.otherColor ?? "#9ca3af",
      ...(again && others.length > 0 && { others }),
    };
    change(base);
    setSearch("");
    if (!again) {
      setCounts(null);
      setKnown([]);
      setCramped(false);
    }
    if (!attribute) return;
    const stats = await load(attribute);
    const now = latest.current;
    // Another field was chosen meanwhile, which has asked for itself.
    if (!stats || now?.attribute !== attribute) return;
    const out = new Set((now.others ?? []).map(String));
    const all = distinctValues(stats.values).map((value) => ({ value }));
    const wanted = all.filter(({ value }) => !out.has(String(value)));
    const found = categoriesFromValues(wanted, categoryColor, MAX_CATEGORIES);
    setKnown(all.map(({ value }) => value));
    setCramped(found.length < Math.min(MAX_CATEGORIES, wanted.length));
    setCounts({
      all: stats.count - stats.nulls,
      of: new Map(stats.values.map(({ value, count }) => [String(value), count])),
    });
    const coloured = keepColors(found, now.categories);
    change({ ...now, categories: inOrderOf(coloured, now.categories) });
  }

  /** Values that can have a colour again, or for the first time. */
  const listed = new Set(categories.map(({ value }) => String(value)));
  const free = [
    ...new Map([...others, ...known].map((value) => [String(value), value])).values(),
  ].filter((value) => !listed.has(String(value)) && hasRoom(categories, value));
  const add = (value: CategoryValue | undefined) => {
    if (!settings || value === undefined) return;
    const { others: _, ...rest } = settings;
    const left = others.filter((item) => String(item) !== String(value));
    change({
      ...rest,
      categories: keepColors([...categories, { value, color: "" }], categories),
      ...(left.length > 0 && { others: left }),
    });
  };

  const remove = (index: number) => {
    if (!settings) return;
    // Drawn first: the keyboard then goes on from the value that took its place.
    const gone = categories[index];
    flushSync(() =>
      change({
        ...settings,
        categories: categories.filter((_, at) => at !== index),
        ...(gone && { others: [...others, gone.value] }),
      }),
    );
    const buttons = [...(list.current?.querySelectorAll<HTMLElement>("[data-remove]") ?? [])];
    const next = buttons.find((button) => Number(button.dataset.remove) >= index) ?? buttons.at(-1);
    next?.focus();
  };

  const long = categories.length > LONG_LIST;
  const wanted = long ? search.trim().toLowerCase() : "";
  const shown = categories.flatMap((category, index) =>
    String(category.value).toLowerCase().includes(wanted) ? [{ category, index }] : [],
  );
  const left = counts
    ? counts.all -
      categories.reduce((sum, { value }) => sum + (counts.of.get(String(value)) ?? 0), 0)
    : 0;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-2">
        <SelectField
          disabled={disabled}
          className="min-w-0 flex-1 basis-48"
          label="Field"
          value={settings?.attribute ?? ""}
          placeholder="Choose a field"
          error={gone}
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
          {categories.length === 0 && (
            <p className="text-sm text-neutral-500">
              No values: every feature gets the other colour.
            </p>
          )}
          {ordering && categories.length > 1 && (
            <CategoryOrder
              categories={categories}
              onMove={(from, to) =>
                change({ ...settings, categories: moved(categories, from, to) })
              }
            />
          )}
          {!ordering && long && (
            <TextField
              label="Find a value"
              type="search"
              value={search}
              disabled={disabled}
              description={
                wanted
                  ? `${shown.length} of ${categories.length} values`
                  : `${categories.length} values have a colour of their own.`
              }
              onChange={(event) => setSearch(event.target.value)}
            />
          )}
          {!ordering && shown.length > 0 && (
            <ul
              ref={list}
              aria-label="Categories"
              className={`grid gap-3 @sm:grid-cols-2 ${long ? "max-h-96 overflow-y-auto rounded-md border border-neutral-200 p-3" : ""}`}
            >
              {shown.map(({ category, index }) => (
                <li
                  key={String(category.value)}
                  // The whole of a text that is cut.
                  title={String(category.value).length > 40 ? String(category.value) : undefined}
                  className="flex min-w-0 items-end gap-1"
                >
                  <ColorField
                    className="min-w-0 flex-1 [overflow-wrap:anywhere] [&>label]:line-clamp-2"
                    label={`“${String(category.value)}”`}
                    value={category.color}
                    onChange={(color) =>
                      change({
                        ...settings,
                        categories: categories.map((item, at) =>
                          at === index ? { ...item, color } : item,
                        ),
                      })
                    }
                  />
                  <IconButton
                    label={`Draw “${String(category.value)}” as other values`}
                    disabled={disabled}
                    data-remove={index}
                    onClick={() => remove(index)}
                  >
                    <LuX className="size-4" aria-hidden />
                  </IconButton>
                </li>
              ))}
            </ul>
          )}
          {categories.length > 1 && !disabled && (
            <div className="space-y-1">
              <div className="flex flex-wrap gap-2">
                <Button
                  onClick={() => {
                    change({ ...settings, categories: sortedByValue(categories) });
                    setSaid("Sorted by value.");
                  }}
                >
                  <LuArrowDownAZ className="size-4" aria-hidden />
                  Sort by value
                </Button>
                <Button aria-pressed={ordering} onClick={() => setOrdering(!ordering)}>
                  <LuArrowUpDown className="size-4" aria-hidden />
                  {ordering ? "Back to the colours" : "Change the order"}
                </Button>
              </div>
              <p className="text-xs text-neutral-500">The legend has them in this order.</p>
              <p role="status" className="sr-only">
                {said}
              </p>
            </div>
          )}
          {cramped && (
            <p className="text-xs text-neutral-500">
              Long texts take room: this field gets {categories.length} values with a colour of
              their own, instead of {MAX_CATEGORIES}.
            </p>
          )}
          {!disabled && free.length > 0 && categories.length < MAX_CATEGORIES && (
            <SelectField
              label="Add a value"
              description="It gets a colour of its own again. “Reload values” leaves out the ones you took off."
              value=""
              placeholder="Choose a value"
              options={free.map((value, index) => ({
                value: String(index),
                label: String(value) || "(empty)",
              }))}
              onChange={(event) => add(free[Number(event.target.value)])}
            />
          )}
          {left > 0 && (
            <p className="text-xs text-neutral-500">
              {left === 1 ? "1 feature has another value and is" : ""}
              {left > 1 ? `${left.toLocaleString()} features have other values and are` : ""} drawn
              in the other colour.
              {categories.length >= MAX_CATEGORIES &&
                ` The ${MAX_CATEGORIES} most common values have a colour of their own.`}
            </p>
          )}
          <ColorField
            label="Other values"
            value={settings.otherColor}
            onChange={(otherColor) => change({ ...settings, otherColor })}
          />
        </>
      )}
    </div>
  );
}

const METHODS: { value: BreakMethod; label: string }[] = [
  { value: "equalInterval", label: "Equal interval" },
  { value: "quantile", label: "Quantile (equal count)" },
  { value: "own", label: "Own (type the edges)" },
];

/** A number as the form shows it: typed ones whole, worked out ones to six digits. */
const numberText = (value: number, exact: boolean) =>
  exact ? String(value) : String(Number(value.toPrecision(6)));

/** What each class or value is, in words. */
function classTexts(settings: GraduatedSettings): string[] {
  const points = pointsOf(settings);
  const text = (value: number | undefined) =>
    value === undefined ? "?" : numberText(value, settings.method === "own");
  let last = Number.NEGATIVE_INFINITY;
  return settings.colors.map((_, index) => {
    const start = settings.smooth ? points[index] : points[index - 1];
    if (start !== undefined) {
      // As the layers are written: what does not rise is left out.
      if (start <= last) return `${text(start)} again: not drawn`;
      last = start;
    }
    const end = index === settings.colors.length - 1;
    if (settings.smooth) {
      return index === 0
        ? `${text(start)} and below`
        : end
          ? `${text(start)} and above`
          : `at ${text(start)}`;
    }
    const next = points.slice(index).find((point) => point > last);
    if (index === 0) return next === undefined ? "all values" : `below ${text(next)}`;
    return end || next === undefined
      ? `${text(start)} and above`
      : `${text(start)} to ${text(next)}`;
  });
}

export function GraduatedEditor({
  layer,
  settings,
  disabled,
  gone,
  onChange,
}: EditorProps<GraduatedSettings>) {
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
  const [lost, setLost] = useState<string[]>([]);
  // What the form has now, for an answer that arrives after another change.
  const latest = useRef(current);
  latest.current = current;
  const change = (next: GraduatedSettings) => {
    latest.current = next;
    onChange(next);
  };
  const classList = useRef<HTMLOListElement>(null);
  /** The first value of typed ones, while the colour is in steps, which have none. */
  const firstValue = useRef<number | undefined>(undefined);
  /** The field whose statistics were asked for. */
  const asked = useRef("");

  // Typed edges are there without any statistics; where the data lies is still told.
  const { attribute, method } = current;
  const wantsRange = method === "own" && attribute !== "" && !disabled && !gone;
  // biome-ignore lint/correctness/useExhaustiveDependencies: once for each field.
  useEffect(() => {
    if (!wantsRange || asked.current === attribute) return;
    asked.current = attribute;
    void load(attribute, MIN_CLASSES, true).then((stats) => {
      const found = stats?.numeric;
      if (found && latest.current.attribute === attribute) {
        setRange({ min: found.min, max: found.max });
      }
    });
  }, [wantsRange, attribute]);
  const apply = ({ settings: next, lost: gone }: Recoloured) => {
    setLost(gone);
    change(next);
    return next;
  };

  /** Asks for the edges of the method, or for typed ones only the range of the data. */
  async function classify(next: GraduatedSettings, start = false) {
    if (!next.attribute) return;
    asked.current = next.attribute;
    const key = (s: GraduatedSettings) =>
      JSON.stringify([s.attribute, s.method, s.classes, s.smooth != null]);
    const stats = await load(next.attribute, classesToAsk(next));
    // Another choice was made meanwhile, which has asked for itself.
    if (key(latest.current) !== key(next)) return;
    const found = stats?.numeric;
    if (found) setRange({ min: found.min, max: found.max });
    if (next.method === "own") {
      if (!start) return;
      const edges = found
        ? withStatistics(latest.current, { ...found, breaks: found.breaks.quantile })
        : latest.current;
      change(toOwn(edges).settings);
    } else if (found) {
      change(withStatistics(latest.current, { ...found, breaks: found.breaks[next.method] }));
    }
  }

  function chooseAttribute(attribute: string) {
    setRange(null);
    const own = current.method === "own" && pointsOf(current).length > 0;
    // Typed edges stay; those worked out for the other field don't.
    const next = own ? { ...current, attribute } : withPoints({ ...current, attribute }, []);
    change(next);
    void classify(next, !own);
  }

  function chooseMethod(method: BreakMethod) {
    if (method === current.method) return;
    if (method === "own") {
      if (!current.attribute) return change({ ...current, method });
      return void apply(toOwn(current));
    }
    firstValue.current = undefined;
    const next = { ...current, method };
    change(next);
    void classify(next);
  }

  async function chooseSmooth(smooth: boolean) {
    if (current.method !== "own") {
      const next = withSmooth(current, smooth, range?.min);
      change(next);
      return classify(next);
    }
    if (!smooth) firstValue.current = current.smooth?.[0];
    const typed = firstValue.current;
    const [edge] = current.breaks;
    let low = typed !== undefined && edge !== undefined && typed < edge ? typed : range?.min;
    if (smooth && low === undefined && current.attribute) {
      const found = (await load(current.attribute, MIN_CLASSES))?.numeric;
      if (found) setRange({ min: found.min, max: found.max });
      low = found?.min;
    }
    change(withSmooth(latest.current, smooth, low));
  }

  const own = current.method === "own";
  const points = pointsOf(current);
  const byHand = changedByHand(current).filter(Boolean).length;
  // Undo and Discard bring a colour back, and then there is nothing to say.
  const away = lost.filter((color) => !current.colors.includes(color));
  const texts = classTexts(current);

  return (
    <div className="space-y-3">
      <div className="grid gap-3 @sm:grid-cols-2">
        <SelectField
          disabled={disabled}
          label="Field"
          value={current.attribute}
          placeholder="Choose a number field"
          error={gone}
          options={numeric.map((attribute) => ({
            value: attribute.name,
            label: fieldOptionWithType(layer, attribute),
          }))}
          onChange={(event) => chooseAttribute(event.target.value)}
        />
        <SelectField
          disabled={disabled}
          label="Method"
          value={current.method}
          options={METHODS}
          onChange={(event) => chooseMethod(event.target.value as BreakMethod)}
        />
        {(!own || points.length > 0) && (
          <SelectField
            disabled={disabled}
            label={current.smooth ? "Colours" : "Classes"}
            description={
              own ? "More or fewer at the top end; the others stay as typed." : undefined
            }
            value={String(own ? current.colors.length : current.classes)}
            options={Array.from({ length: MAX_CLASSES - MIN_CLASSES + 1 }, (_, index) => ({
              value: String(index + MIN_CLASSES),
              label: String(index + MIN_CLASSES),
            }))}
            onChange={(event) => {
              const count = Number(event.target.value);
              if (own) apply(withOwnCount(latest.current, count, range?.max));
              else void classify(apply(withCount(current, count)));
            }}
          />
        )}
        <SelectField
          disabled={disabled}
          label="Colour ramp"
          value={current.ramp}
          options={(Object.keys(RAMPS) as RampName[]).map((ramp) => ({
            value: ramp,
            label: RAMP_LABELS[ramp],
          }))}
          onChange={(event) =>
            change(withRamp(current, isRampName(event.target.value) ? event.target.value : "blues"))
          }
        />
      </div>
      <Checkbox
        label="Smooth"
        description="The colour runs evenly from one value to the next, instead of in steps."
        checked={current.smooth != null}
        disabled={disabled}
        onCheckedChange={(checked) => void chooseSmooth(checked)}
      />
      {loading && <Spinner className="size-4 text-neutral-500" label="Loading classes" />}
      {error && <Alert>{error}</Alert>}
      {current.attribute && own && points.length > 0 && (
        <PointFields
          settings={current}
          range={range}
          disabled={disabled}
          onChange={(next) => change(withPoints(latest.current, next))}
          onAdd={(value) => apply(addPoint(latest.current, value))}
          onRemove={(at) => apply(removePoint(latest.current, at))}
        />
      )}
      {current.attribute && !loading && points.length === 0 && (
        <p className="text-sm text-neutral-500">
          There are no edges, so every feature has the first colour. With the method “Own” you can
          type them.
        </p>
      )}
      {current.attribute && (own || !loading) && points.length > 0 && (
        <ol ref={classList} aria-label="Classes" className="grid gap-3 text-sm @sm:grid-cols-2">
          {current.colors.map((color, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a class is its place.
            <li key={index} className="min-w-0">
              <ColorField
                label={texts[index] ?? ""}
                value={color}
                onChange={(next) =>
                  change({
                    ...latest.current,
                    colors: latest.current.colors.map((item, at) => (at === index ? next : item)),
                  })
                }
              />
            </li>
          ))}
        </ol>
      )}
      <div role="status" className="space-y-2 text-xs text-neutral-500 empty:hidden">
        {away.length > 0 && (
          <p className="text-amber-800">
            {away.length === 1 ? "A colour that was" : "Colours that were"} changed by hand went
            with {away.length === 1 ? "its class" : "their classes"}: {away.join(", ")}.
          </p>
        )}
        {byHand > 0 && (
          <p>
            {byHand === 1 ? "1 colour is" : `${byHand} colours are`} changed by hand and stay
            {byHand === 1 ? "s" : ""} with {byHand === 1 ? "its class" : "their classes"} when you
            choose another ramp, method or field. The ramp gives the others.
          </p>
        )}
      </div>
      {byHand > 0 && (
        <Button
          disabled={disabled}
          onClick={() => {
            // The button goes, so the keyboard goes on from the colours.
            flushSync(() => change(withoutHandColors(current)));
            classList.current?.querySelector<HTMLElement>('input[type="text"]')?.focus();
          }}
        >
          <LuRotateCcw className="size-4" aria-hidden />
          All colours from the ramp
        </Button>
      )}
      {current.attribute && (
        <ColorField
          label="No value"
          value={current.noDataColor}
          onChange={(noDataColor) => change({ ...current, noDataColor })}
        />
      )}
    </div>
  );
}

/** The typed edges, or with a smooth colour the value of each colour. Only a list in order reaches the map. */
function PointFields({
  settings,
  range,
  disabled,
  onChange,
  onAdd,
  onRemove,
}: {
  settings: GraduatedSettings;
  range: { min: number; max: number } | null;
  disabled: boolean;
  onChange: (points: number[]) => void;
  onAdd: (value: number) => void;
  onRemove: (index: number) => void;
}) {
  const id = useId();
  const smooth = settings.smooth != null;
  const what = smooth ? "Value" : "Edge";
  const points = pointsOf(settings);
  const key = JSON.stringify(points);
  // What was typed, while the points it began from are there; points from elsewhere win.
  // The style has none of it before the field is left: `1,23` is on the way to `1,234`.
  const { loads, onTyping } = useContext(Unfinished);
  const [typed, setTyped] = useState<{ texts: string[]; at: number; from: string } | null>(null);
  const from = `${loads}:${key}`;
  const mine = typed?.from === from ? typed : null;
  const texts = mine?.texts ?? points.map(String);
  const { values, problems } = readPoints(texts, mine?.at ?? null);
  const typing = mine !== null;
  useEffect(() => {
    onTyping(typing);
    return () => {
      onTyping(false);
      if (typing) forgetUnfinished();
    };
  }, [typing, onTyping]);
  /** Puts what was typed into the style, once all of it is right. It then reads as it was understood: 12,5 as 12.5. */
  const finish = () => {
    if (!mine || !values) return;
    setTyped(null);
    if (JSON.stringify(values) !== key) onChange(values);
  };

  const [adding, setAdding] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const root = useRef<HTMLFieldSetElement>(null);
  // The keyboard goes on from what takes the place of a removed one, once it is drawn.
  const [focus, setFocus] = useState<number | null>(null);
  useEffect(() => {
    if (focus === null) return;
    const inputs = root.current?.querySelectorAll<HTMLElement>("[data-point]");
    inputs?.[Math.min(focus, inputs.length - 1)]?.focus();
    setFocus(null);
  }, [focus]);

  const full = settings.colors.length >= MAX_CLASSES;
  const few = settings.colors.length <= MIN_CLASSES;
  const add = (event?: FormEvent) => {
    event?.preventDefault();
    const read = readTyped(adding);
    if ("problem" in read) return setProblem(read.problem);
    if (points.includes(read.value)) {
      return setProblem(`There is ${smooth ? "a value" : "an edge"} at ${read.value} already.`);
    }
    setAdding("");
    setProblem(null);
    onAdd(read.value);
  };

  return (
    <fieldset
      ref={root}
      aria-describedby={`${id}-help`}
      className="space-y-3 rounded-md border border-neutral-200 p-3"
    >
      <legend className="px-1 text-sm font-medium text-neutral-800">
        {smooth ? "The value of each colour" : "Edges between the classes"}
      </legend>
      <ol className="grid gap-3 @sm:grid-cols-2">
        {texts.map((text, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: an edge is its place.
          <li key={index}>
            <TextField
              label={`${what} ${index + 1}`}
              inputMode="text"
              autoComplete="off"
              value={text}
              disabled={disabled}
              data-point=""
              error={problems[index] ?? undefined}
              onChange={(event) => {
                setTyped({ texts: texts.with(index, event.target.value), at: index, from });
              }}
              onBlur={finish}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                event.preventDefault();
                finish();
              }}
              beside={
                <IconButton
                  label={`Remove ${what.toLowerCase()} ${index + 1}`}
                  tooltip={few ? "There are at least two classes." : undefined}
                  focusableWhenDisabled
                  disabled={disabled || few}
                  onClick={() => {
                    onRemove(index);
                    setFocus(index);
                  }}
                >
                  <LuX className="size-4" aria-hidden />
                </IconButton>
              }
            />
          </li>
        ))}
      </ol>
      {values === null && (
        <p role="status" className="text-xs text-amber-800">
          The map keeps the last numbers that were in order.
        </p>
      )}
      {full ? (
        <p className="text-xs text-neutral-500">
          There are {MAX_CLASSES} {smooth ? "colours" : "classes"}, which is the most.
        </p>
      ) : (
        <TextField
          label={smooth ? "Another value" : "Another edge"}
          description="It goes to its place in the list."
          autoComplete="off"
          value={adding}
          disabled={disabled || values === null}
          error={problem ?? undefined}
          onChange={(event) => {
            setAdding(event.target.value);
            setProblem(null);
          }}
          onKeyDown={(event) => {
            // The form around it would save the style.
            if (event.key === "Enter") add(event);
          }}
          beside={
            <Button disabled={disabled || values === null} onClick={() => add()}>
              <LuPlus className="size-4" aria-hidden />
              Add
            </Button>
          }
        />
      )}
      <p id={`${id}-help`} className="text-xs text-neutral-500">
        {range &&
          `The data goes from ${numberText(range.min, false)} to ${numberText(range.max, false)}. `}
        {smooth
          ? "Below the first value and above the last the colour stays as it is there. "
          : "An edge belongs to the class above it. "}
        Numbers may lie outside the data. Another method replaces them.
      </p>
    </fieldset>
  );
}
