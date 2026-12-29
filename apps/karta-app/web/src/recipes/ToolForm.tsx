/**
 * The form of an installed tool's step (D-260), made from its manifest. All of the tool's
 * own text is shown as text only.
 */
import { geometryFamily, toolTakesField } from "@karta/job-types/recipe";
import {
  fieldParam,
  type ToolInput,
  type ToolManifest,
  type ToolParam,
} from "@karta/job-types/tool";
import { type ReactNode, useId } from "react";
import type { Layer, LayerAttribute } from "../api/types.ts";
import { fieldOption } from "../layers/fieldText.ts";
import {
  Checkbox,
  Collapsible,
  MultiSelectField,
  NumberField,
  SelectField,
  TextArea,
  TextField,
} from "../ui/index.tsx";
import { fieldsOf, type LayersById, type StepDraft, type StepErrors } from "./draft.ts";
import { layerOptions } from "./layerOptions.ts";
import { isTyped, listDraft, valueText, withoutFieldsOf } from "./params.ts";

/** Where a setting that may stay empty has no value. */
const NOT_SET = "";

export function ToolForm({
  manifest,
  step,
  fields,
  optionOf,
  layers,
  byId,
  errors,
  onChange,
}: {
  manifest: ToolManifest;
  step: StepDraft;
  /** Of the result so far, the tool's first input. */
  fields: readonly LayerAttribute[];
  optionOf: (field: string) => string;
  layers: readonly Layer[];
  byId: LayersById;
  errors: StepErrors;
  onChange: (update: Partial<StepDraft>) => void;
}) {
  const [first, ...others] = manifest.inputs;
  const required = new Set(manifest.params.required);
  const params = Object.entries(manifest.params.properties);
  const optional = params.filter(([name]) => !required.has(name));

  const setInput = (name: string, layer: string) => {
    const { [name]: _, ...rest } = step.inputs;
    const next = byId.get(layer);
    const names = new Set(next ? fieldsOf(next).map((field) => field.name) : []);
    onChange({
      inputs: layer === "" ? rest : { ...rest, [name]: layer },
      params: withoutFieldsOf(manifest, name, step.params, names),
    });
  };
  const setParam = (name: string, value: unknown) => {
    const { [name]: _, ...rest } = step.params;
    onChange({ params: value === undefined ? rest : { ...rest, [name]: value } });
  };
  const param = ([name, schema]: [string, ToolParam]) => {
    const input = fieldParam(schema)?.input;
    const layer = input === undefined ? undefined : byId.get(step.inputs[input] ?? "");
    return (
      <ParamField
        key={name}
        name={name}
        param={schema}
        required={required.has(name)}
        value={step.params[name]}
        error={errors.params?.[name]}
        fields={input === first?.name ? fields : layer ? fieldsOf(layer) : null}
        optionOf={layer ? (field) => fieldOption(layer, field) : optionOf}
        onChange={(value) => setParam(name, value)}
      />
    );
  };

  return (
    <>
      {others.map((input) => (
        <InputField
          key={input.name}
          input={input}
          value={step.inputs[input.name] ?? ""}
          error={errors.inputs?.[input.name]}
          layers={layers}
          byId={byId}
          onChange={(layer) => setInput(input.name, layer)}
        />
      ))}
      {params.filter(([name]) => required.has(name)).map(param)}
      {optional.length > 0 && (
        <Collapsible
          defaultOpen={optional.some(([name]) => step.params[name] !== undefined)}
          summary={
            <span>
              {required.size > 0 ? "More settings" : "Settings"}
              {optional.some(([name]) => errors.params?.[name]) && (
                <span className="font-normal text-red-600">, with a mistake</span>
              )}
            </span>
          }
          className="text-sm"
        >
          <div className="space-y-3">{optional.map(param)}</div>
        </Collapsible>
      )}
    </>
  );
}

/** The layers of the right kind only: any other is refused. */
const takes = (input: ToolInput) => (layer: Layer) =>
  layer.kind === input.kind &&
  (!input.geometry || geometryFamily(layer.geometryType) === input.geometry);

function InputField({
  input,
  value,
  error,
  layers,
  byId,
  onChange,
}: {
  input: ToolInput;
  value: string;
  error: string | undefined;
  layers: readonly Layer[];
  byId: LayersById;
  onChange: (layer: string) => void;
}) {
  const optional = input.required === false;
  const options = layerOptions(layers.filter(takes(input)), value, byId);
  return (
    <SelectField
      label={`${input.title ?? input.name}${optional ? " (optional)" : ""}`}
      className="max-w-xl"
      value={value}
      placeholder={optional ? "None" : "Choose a layer"}
      options={optional ? [{ value: NOT_SET, label: "None" }, ...options] : options}
      error={error}
      description={
        <Lines>
          {input.description}
          {options.length === 0 && noLayer(input)}
          {optional && value === "" && input.whenAbsent && `Without it: ${input.whenAbsent}`}
        </Lines>
      }
      onValueChange={onChange}
    />
  );
}

const KINDS = { point: "points", line: "lines", polygon: "areas" };
const noLayer = ({ kind, geometry }: ToolInput) =>
  kind === "raster"
    ? "You have no raster of values that you may export."
    : `You have no layer with ${geometry ? KINDS[geometry] : "features"} that you may export.`;

/** Each text on a line of its own. */
function Lines({ children }: { children: ReactNode[] }) {
  return children
    .filter((text) => typeof text === "string" && text !== "")
    .map((text) => (
      <span key={String(text)} className="block break-words">
        {text}
      </span>
    ));
}

function ParamField({
  name,
  param,
  required,
  value,
  error,
  fields,
  optionOf,
  onChange,
}: {
  name: string;
  param: ToolParam;
  required: boolean;
  /** Not there: not set. */
  value: unknown;
  error: string | undefined;
  /** Those of the input that this setting names a field of; null without its layer. */
  fields: readonly LayerAttribute[] | null;
  optionOf: (field: string) => string;
  onChange: (value: unknown) => void;
}) {
  const label = param.title ?? name;
  const preset = param.default === undefined ? undefined : valueText(param.default);
  const about = (more?: string | false) => (
    <Lines>
      {param.description}
      {more}
    </Lines>
  );
  const shared = { label, error, className: "max-w-xl" };
  const byDefault = preset !== undefined && `Default: ${preset}.`;

  const names = fieldParam(param);
  if (names) {
    const options = (fields ?? [])
      .filter((field) => toolTakesField(names.types, field.type))
      .map(({ name }) => ({
        value: name,
        label: name === param.default ? `${optionOf(name)} (default)` : optionOf(name),
      }));
    const help = fields === null ? "Choose the layer first." : options.length === 0 && NO_FIELD;
    if (param.type === "array") {
      return (
        <MultiSelectField
          {...shared}
          description={about(help || byDefault)}
          value={Array.isArray(value) ? value.map(String) : []}
          max={param.maxItems}
          placeholder={preset ?? "Choose fields"}
          options={options}
          onValueChange={(next) => onChange(next.length > 0 ? next : undefined)}
        />
      );
    }
    // The default may name a field that this layer doesn't have.
    const there = options.some((option) => option.value === param.default);
    const open = !required && param.default === undefined;
    return (
      <SelectField
        {...shared}
        description={about(help || (!there && byDefault))}
        value={typeof value === "string" ? value : there ? String(param.default) : NOT_SET}
        placeholder="Choose a field"
        options={open ? [{ value: NOT_SET, label: "None" }, ...options] : options}
        onValueChange={(next) => onChange(next || undefined)}
      />
    );
  }

  const choices = param.type === "array" ? param.items : param;
  if ("enum" in choices && choices.enum) {
    const list: unknown[] = choices.enum;
    // By their place: a number and a text may look the same.
    const options = list.map((item, index) => ({
      value: String(index),
      label: item === param.default ? `${valueText(item)} (default)` : valueText(item),
    }));
    if (param.type === "array") {
      const chosen = Array.isArray(value) ? value : [];
      return (
        <MultiSelectField
          {...shared}
          description={about(byDefault)}
          value={chosen.map((item) => String(list.indexOf(item)))}
          max={param.maxItems}
          placeholder={preset ?? "Choose"}
          options={options}
          onValueChange={(next) =>
            onChange(next.length > 0 ? next.map((index) => list[Number(index)]) : undefined)
          }
        />
      );
    }
    const at = list.indexOf(value === undefined ? param.default : value);
    const open = !required && param.default === undefined;
    return (
      <SelectField
        {...shared}
        description={about()}
        value={at < 0 ? NOT_SET : String(at)}
        placeholder="Choose"
        options={open ? [{ value: NOT_SET, label: "Not set" }, ...options] : options}
        onValueChange={(next) => onChange(next === NOT_SET ? undefined : list[Number(next)])}
      />
    );
  }

  if (param.type === "boolean") {
    if (param.default !== undefined) {
      return (
        <div>
          <Checkbox
            label={label}
            description={about(`Default: ${valueText(param.default).toLowerCase()}.`)}
            checked={typeof value === "boolean" ? value : param.default}
            onCheckedChange={onChange}
          />
          {error && <p className="mt-1 text-xs text-red-600">{error}</p>}
        </div>
      );
    }
    return (
      <SelectField
        {...shared}
        description={about()}
        value={typeof value === "boolean" ? String(value) : NOT_SET}
        placeholder="Choose"
        options={[
          ...(required ? [] : [{ value: NOT_SET, label: "Not set" }]),
          { value: "true", label: "Yes" },
          { value: "false", label: "No" },
        ]}
        onValueChange={(next) => onChange(next === NOT_SET ? undefined : next === "true")}
      />
    );
  }

  if (param.type === "integer" || param.type === "number") {
    return (
      <LabelledNumber
        {...shared}
        description={about(byDefault)}
        value={typeof value === "number" ? value : null}
        placeholder={preset}
        min={param.minimum}
        max={param.maximum}
        onChange={(next) => onChange(next ?? undefined)}
      />
    );
  }

  if (isTyped(param) && param.type === "array") {
    const text = listDraft(param, value);
    const set = (next: string) => onChange(next === "" ? undefined : next);
    return param.items.type === "string" ? (
      <TextArea
        {...shared}
        description={about(byDefault || "One on each line.")}
        value={text}
        placeholder={preset}
        onChange={(event) => set(event.target.value)}
      />
    ) : (
      <TextField
        {...shared}
        description={about(byDefault || "With commas between them.")}
        value={text}
        placeholder={preset}
        autoComplete="off"
        onChange={(event) => set(event.target.value)}
      />
    );
  }

  return (
    <TextField
      {...shared}
      description={about(byDefault)}
      value={typeof value === "string" ? value : ""}
      placeholder={preset}
      autoComplete="off"
      onChange={(event) => onChange(event.target.value || undefined)}
    />
  );
}

const NO_FIELD = "This layer has no field that fits.";

export function LabelledNumber({
  label,
  description,
  error,
  className,
  value,
  onChange,
  ...input
}: {
  label: string;
  description?: ReactNode;
  error: string | undefined;
  className?: string;
  value: number | null;
  onChange: (value: number | null) => void;
  placeholder?: string | undefined;
  min?: number | undefined;
  max?: number | undefined;
}) {
  const id = useId();
  return (
    <div className={`flex flex-col gap-1 ${className ?? ""}`}>
      <label htmlFor={id} className="text-sm font-medium text-neutral-800">
        {label}
      </label>
      <NumberField
        {...input}
        id={id}
        className="max-w-56"
        value={value}
        invalid={Boolean(error)}
        aria-describedby={`${id}-more`}
        onValueChange={onChange}
      />
      <div id={`${id}-more`} className="space-y-1 text-xs">
        {description && <p className="text-neutral-500">{description}</p>}
        {error && <p className="text-red-600">{error}</p>}
      </div>
    </div>
  );
}
