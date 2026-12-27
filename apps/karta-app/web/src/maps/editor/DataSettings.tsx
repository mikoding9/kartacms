/** What the author can set of a number, a chart and a filter (D-211 to D-213). */
import {
  type ChartBlock,
  type DataBlock,
  dataBlockProblem,
  FIELD_KINDS,
  type FilterBlock,
  hasParts,
  type Measure,
  type NumberBlock,
  partsLimit,
} from "@karta/job-types/map-data";
import type { AttributeKind } from "@karta/job-types/row-rule";
import { Alert, Checkbox, NumberField, SelectField, TextField } from "../../ui/index.tsx";
import { ChartColours } from "./ChartColours.tsx";
import { chartKinds, type DataSource, firstField, refit, renamed, suiting } from "./dataSource.ts";
import { Labelled } from "./PanelSettings.tsx";

type Change = (change: Record<string, unknown>) => void;

interface Props<T extends DataBlock> {
  block: T;
  sources: readonly DataSource[];
  onChange: Change;
}

export function DataSettings({ block, sources, onChange }: Props<DataBlock>) {
  const source = sources.find((s) => s.id === block.layer);
  const problem = source
    ? dataBlockProblem(block, source.fields)
    : "Its layer is not on this map any more, or has no rows that Karta can add up. Choose another.";
  /** All that differs, so that what no longer fits is taken off. */
  const swap = (next: DataBlock | null) => {
    if (!next) return;
    const gone = Object.fromEntries(Object.keys(block).map((key) => [key, undefined]));
    const to = sources.find((s) => s.id === next.layer);
    onChange({ ...gone, ...renamed(block, source, next, to) });
  };
  const props = { source, sources, swap, onChange };
  return (
    <>
      {problem && <Alert tone="warning">{problem}</Alert>}
      <SelectField
        label="Layer"
        value={source ? block.layer : ""}
        placeholder="Choose a layer"
        options={sources
          .filter((s) => refit(block, s) !== null)
          .map(({ id, title }) => ({ value: id, label: title }))}
        onValueChange={(id) =>
          swap(
            refit(
              block,
              sources.find((s) => s.id === id),
            ),
          )
        }
      />
      {block.type === "number" && <NumberSettings {...props} block={block} />}
      {block.type === "chart" && <ChartSettings {...props} block={block} />}
      {block.type === "filter" && <FilterSettings {...props} block={block} />}
      <TextField
        label="Heading"
        description="With a heading, visitors can fold the block."
        maxLength={200}
        value={block.heading ?? ""}
        onChange={(event) => onChange({ heading: event.target.value || undefined })}
      />
      {block.heading && (
        <Checkbox
          label="Starts folded"
          checked={block.folded ?? false}
          onCheckedChange={(on) => onChange({ folded: on || undefined })}
        />
      )}
    </>
  );
}

interface Inner<T extends DataBlock> extends Props<T> {
  source: DataSource | undefined;
  swap: (next: DataBlock | null) => void;
}

function FieldSelect({
  label,
  description,
  source,
  kinds,
  value,
  none,
  onChange,
}: {
  label: string;
  description?: string;
  source: DataSource | undefined;
  kinds: readonly AttributeKind[];
  value: string | undefined;
  /** What choosing no field is called; absent: one must be chosen. */
  none?: string;
  onChange: (name: string | undefined) => void;
}) {
  const fields = suiting(source, kinds);
  return (
    <SelectField
      label={label}
      description={description}
      value={fields.find((f) => f.name === value)?.name ?? ""}
      placeholder="Choose a field"
      options={[
        ...(none ? [{ value: "", label: none }] : []),
        ...fields.map((f) => ({ value: f.name, label: f.label })),
      ]}
      onValueChange={(name) => onChange(name || undefined)}
    />
  );
}

const MEASURES: Record<Measure["of"], string> = {
  count: "How many rows",
  sum: "The sum of a field",
  avg: "The average of a field",
  min: "The smallest of a field",
  max: "The largest of a field",
};

function MeasureFields({
  source,
  measure,
  among,
  dates,
  onChange,
}: {
  source: DataSource | undefined;
  measure: Measure | undefined;
  among: readonly Measure["of"][];
  /** The smallest and largest may be a date. */
  dates: boolean;
  onChange: Change;
}) {
  const kindsOf = (of: Measure["of"]): readonly AttributeKind[] =>
    of === "count" ? [] : dates ? FIELD_KINDS[of] : ["number"];
  const { of = "count", field } = measure ?? {};
  const offered = among.filter((m) => m === "count" || firstField(source, kindsOf(m)));
  if (offered.length < 2) return null;
  return (
    <>
      <SelectField
        label="What it shows"
        value={of}
        options={offered.map((m) => ({ value: m, label: MEASURES[m] }))}
        onValueChange={(next) => {
          if (next === "count") return onChange({ measure: undefined });
          const kinds = kindsOf(next);
          const kept = suiting(source, kinds).some((f) => f.name === field);
          onChange({ measure: { of: next, field: kept ? field : firstField(source, kinds) } });
        }}
      />
      {of !== "count" && (
        <FieldSelect
          label="Of the field"
          source={source}
          kinds={kindsOf(of)}
          value={field}
          onChange={(name) => name && onChange({ measure: { of, field: name } })}
        />
      )}
    </>
  );
}

function RowsSelect({
  rows = "view",
  onChange,
}: {
  rows: "view" | "all" | undefined;
  onChange: Change;
}) {
  return (
    <SelectField
      label="Counts"
      value={rows}
      options={[
        { value: "view", label: "What is in view" },
        { value: "all", label: "The whole layer" },
      ]}
      onValueChange={(next) => onChange({ rows: next === "view" ? undefined : next })}
    />
  );
}

function Whole({
  label,
  value,
  usual,
  min,
  max,
  onChange,
}: {
  label: string;
  value: number | undefined;
  usual: string;
  min: number;
  max: number;
  onChange: (value: number | undefined) => void;
}) {
  return (
    <Labelled label={label}>
      {(id) => (
        <NumberField
          aria-labelledby={id}
          value={value ?? null}
          placeholder={usual}
          min={min}
          max={max}
          step={1}
          onValueChange={(next) => onChange(next === null ? undefined : Math.round(next))}
        />
      )}
    </Labelled>
  );
}

function NumberSettings({ block, source, onChange }: Inner<NumberBlock>) {
  return (
    <>
      <MeasureFields
        source={source}
        measure={block.measure}
        among={["count", "sum", "avg", "min", "max"]}
        dates
        onChange={onChange}
      />
      <RowsSelect rows={block.rows} onChange={onChange} />
      <TextField
        label="Text"
        description="{value} is where the number goes, as in “{value} parks in view”."
        placeholder="{value}"
        maxLength={200}
        value={block.text ?? ""}
        onChange={(event) => onChange({ text: event.target.value || undefined })}
      />
      <Whole
        label="Decimals"
        usual="As it suits"
        min={0}
        max={6}
        value={block.decimals}
        onChange={(decimals) => onChange({ decimals })}
      />
      <SelectField
        label="Size"
        value={block.size ?? "xl"}
        options={[
          { value: "s", label: "Small" },
          { value: "m", label: "Medium" },
          { value: "l", label: "Large" },
          { value: "xl", label: "Very large" },
        ]}
        onValueChange={(size) => onChange({ size })}
      />
      <SelectField
        label="Line up"
        value={block.align ?? "start"}
        options={[
          { value: "start", label: "Left" },
          { value: "center", label: "Centre" },
          { value: "end", label: "Right" },
        ]}
        onValueChange={(align) => onChange({ align: align === "start" ? undefined : align })}
      />
    </>
  );
}

const FORMS: Record<ChartBlock["form"], string> = {
  bars: "Bars",
  pie: "Pie",
  ring: "Ring",
  stack: "One bar in parts",
  histogram: "Histogram",
  line: "Line over time",
};

function ChartSettings({ block, source, swap, onChange }: Inner<ChartBlock>) {
  const { form } = block;
  const parts = hasParts(block);
  const forms = (Object.keys(FORMS) as ChartBlock["form"][]).filter(
    (f) => f === form || firstField(source, chartKinds(f)),
  );
  return (
    <>
      <SelectField
        label="Kind of chart"
        value={form}
        options={forms.map((value) => ({ value, label: FORMS[value] }))}
        onValueChange={(next) => swap(refit({ ...block, form: next }, source))}
      />
      <FieldSelect
        label={form === "line" ? "Date" : form === "histogram" ? "Numbers" : "A part for each"}
        source={source}
        kinds={chartKinds(form)}
        value={block.field}
        onChange={(field) => {
          if (!field) return;
          const { heading } = renamed(block, source, { ...block, field }, source);
          onChange({
            field,
            ...(heading !== block.heading && { heading }),
            // The colours are of the other field's values; a line's are of `by`.
            ...(parts && block.colors && { colors: undefined }),
          });
        }}
      />
      {form !== "histogram" && (
        <MeasureFields
          source={source}
          measure={block.measure}
          among={
            parts && form !== "bars" ? ["count", "sum"] : ["count", "sum", "avg", "min", "max"]
          }
          dates={false}
          onChange={onChange}
        />
      )}
      <RowsSelect rows={block.rows} onChange={onChange} />
      {parts && (
        <Whole
          label="Parts at most"
          usual={String(partsLimit({ ...block, limit: undefined } as unknown as ChartBlock))}
          min={2}
          max={form === "bars" ? 20 : 6}
          value={block.limit}
          onChange={(limit) => onChange({ limit })}
        />
      )}
      {parts && (
        <SelectField
          label="Order"
          value={block.sort ?? "size"}
          options={[
            { value: "size", label: "The largest first" },
            { value: "value", label: "By name or number" },
          ]}
          onValueChange={(sort) => onChange({ sort: sort === "size" ? undefined : sort })}
        />
      )}
      {form === "histogram" && (
        <Whole
          label="Steps, about"
          usual="15"
          min={5}
          max={30}
          value={block.steps}
          onChange={(steps) => onChange({ steps })}
        />
      )}
      {form === "line" && (
        <>
          <SelectField
            label="A point for each"
            value={block.every ?? ""}
            options={[
              { value: "", label: "What suits the dates" },
              { value: "day", label: "Day" },
              { value: "week", label: "Week" },
              { value: "month", label: "Month" },
              { value: "year", label: "Year" },
            ]}
            onValueChange={(every) => onChange({ every: every || undefined })}
          />
          <FieldSelect
            label="A line for each"
            description="The five most frequent values get a line, the rest one together."
            source={source}
            kinds={FIELD_KINDS.by}
            value={block.by}
            none="One line for all"
            onChange={(by) =>
              onChange({
                by,
                ...(block.colors && { colors: undefined }),
                ...(by && block.color && { color: undefined }),
              })
            }
          />
        </>
      )}
      {block.measure && (
        <Whole
          label="Decimals"
          usual="As it suits"
          min={0}
          max={6}
          value={block.decimals}
          onChange={(decimals) => onChange({ decimals })}
        />
      )}
      <ChartColours
        key={`${block.layer} ${form} ${block.field} ${block.by}`}
        block={block}
        source={source}
        onChange={onChange}
      />
      {parts && (
        <Checkbox
          label="A click filters the map"
          description="A second click shows everything again."
          checked={block.clicks !== false}
          onCheckedChange={(on) => onChange({ clicks: on ? undefined : false })}
        />
      )}
    </>
  );
}

const FILTERS: Record<FilterBlock["form"], string> = {
  values: "A list of values",
  range: "From one number to another",
  dates: "From one date to another",
  switch: "A switch for yes",
};

function FilterSettings({ block, source, sources, swap, onChange }: Inner<FilterBlock>) {
  const kinds = FIELD_KINDS[block.form];
  const forms = (Object.keys(FILTERS) as FilterBlock["form"][]).filter(
    (f) => f === block.form || firstField(source, FIELD_KINDS[f]),
  );
  const others = sources.filter((s) => s.id !== block.layer && firstField(s, kinds));
  const also = block.also ?? [];
  const setAlso = (next: typeof also) => onChange({ also: next.length > 0 ? next : undefined });
  return (
    <>
      <SelectField
        label="Kind of filter"
        value={block.form}
        options={forms.map((value) => ({ value, label: FILTERS[value] }))}
        onValueChange={(form) => {
          const next = refit({ ...block, form }, source);
          if (next) delete next.also;
          swap(next);
        }}
      />
      <FieldSelect
        label="Field"
        source={source}
        kinds={kinds}
        value={block.field}
        onChange={(field) => field && onChange({ field })}
      />
      {block.form === "switch" && (
        <TextField
          label="Text beside the switch"
          description="On, it leaves only the rows where the field is yes."
          placeholder={source?.fields.find((f) => f.name === block.field)?.label}
          maxLength={200}
          value={block.label ?? ""}
          onChange={(event) => onChange({ label: event.target.value || undefined })}
        />
      )}
      {others.length > 0 && (
        <fieldset className="space-y-2">
          <legend className="mb-1 text-sm font-medium text-neutral-800">Filters as well</legend>
          {others.map((other) => {
            const joined = also.find((o) => o.layer === other.id);
            return (
              <div key={other.id} className="space-y-1.5">
                <Checkbox
                  label={other.title}
                  checked={joined !== undefined}
                  onCheckedChange={(on) => {
                    const rest = also.filter((o) => o.layer !== other.id);
                    // The field of the same name, where there is one.
                    const same = suiting(other, kinds).find((f) => f.name === block.field)?.name;
                    const field = same ?? firstField(other, kinds);
                    setAlso(
                      on && field ? [...rest, { layer: other.id, field }].slice(0, 10) : rest,
                    );
                  }}
                />
                {joined && (
                  <FieldSelect
                    label={`Field of ${other.title}`}
                    source={other}
                    kinds={kinds}
                    value={joined.field}
                    onChange={(field) =>
                      field &&
                      setAlso(also.map((o) => (o.layer === other.id ? { ...o, field } : o)))
                    }
                  />
                )}
              </div>
            );
          })}
        </fieldset>
      )}
    </>
  );
}
