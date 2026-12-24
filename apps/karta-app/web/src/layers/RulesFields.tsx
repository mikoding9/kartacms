/**
 * The "Rules" part of a field in the Fields section (D-180): what the field asks when
 * someone adds or edits a feature. Only the rules that suit the field's type. The
 * values are kept as typed; Save checks them (FieldsSection).
 */
import { FIELD_RULE_LIMITS, ruleApplies } from "@karta/job-types/form-rules";
import { type ClipboardEvent, type KeyboardEvent, useRef } from "react";
import { LuPlus, LuX } from "react-icons/lu";
import type { FieldKind } from "../fields/format.ts";
import { Button, Checkbox, Fieldset, IconButton, Input, TextField } from "../ui/index.tsx";
import type { FieldRow, RulesDraft } from "./fieldsDraft.ts";
import { SelectField } from "./shared.tsx";

/** The input for a value of the field, as in the feature form. */
function valueInput(kind: FieldKind) {
  switch (kind) {
    case "number":
      return { type: "number", step: "any" };
    case "date":
      return { type: "date" };
    case "timestamp":
      return { type: "datetime-local", step: 1 };
    case "timestamptz":
      return { type: "text", placeholder: "2026-01-31T09:30:00+00:00" };
    default:
      return { type: "text" };
  }
}

/** Pasted lines as choices: a value on each, and after a tab its label. */
export function pastedChoices(text: string): RulesDraft["choices"] {
  return text.split(/\r\n|\r|\n/).flatMap((line) => {
    const [value = "", label = ""] = line.split("\t");
    return value.trim() ? [{ value: value.trim(), label: label.trim() }] : [];
  });
}

export function RulesFields({
  row,
  onChange,
}: {
  row: FieldRow;
  onChange: (rules: RulesDraft) => void;
}) {
  const { kind, rules } = row;
  const set = (update: Partial<RulesDraft>) => onChange({ ...rules, ...update });
  const input = valueInput(kind);
  const isNumber = kind === "number";
  return (
    <Fieldset legend="Rules" className="space-y-3 border-t border-neutral-200 pt-3">
      <p className="text-xs text-neutral-500">
        Checked when someone adds a feature or changes this field. Loading a file is not checked.
      </p>
      <Checkbox
        label="Required"
        checked={rules.required}
        onCheckedChange={(required) => set({ required })}
      />
      {ruleApplies(kind, "min") && (
        <div className="grid gap-3 sm:grid-cols-2">
          <TextField
            {...input}
            label={isNumber ? "Minimum" : "Earliest"}
            value={rules.min}
            onChange={(event) => set({ min: event.target.value })}
          />
          <TextField
            {...input}
            label={isNumber ? "Maximum" : "Latest"}
            value={rules.max}
            onChange={(event) => set({ max: event.target.value })}
          />
        </div>
      )}
      {ruleApplies(kind, "maxLength") && (
        <TextField
          label="Most characters"
          type="number"
          min={1}
          step={1}
          className="max-w-40"
          value={rules.maxLength}
          onChange={(event) => set({ maxLength: event.target.value })}
        />
      )}
      {ruleApplies(kind, "choices") && (
        <Choices
          type={input.type}
          choices={rules.choices}
          onChange={(choices) => set({ choices })}
        />
      )}
      {ruleApplies(kind, "default") && (
        <DefaultField row={row} onChange={(next) => set({ default: next })} />
      )}
    </Fieldset>
  );
}

const DEFAULT_LABEL = "Default for new features";

function DefaultField({ row, onChange }: { row: FieldRow; onChange: (value: string) => void }) {
  const { kind, rules } = row;
  const listed = rules.choices.filter((choice) => choice.value.trim() !== "");
  if (kind !== "boolean" && listed.length === 0) {
    return (
      <TextField
        {...valueInput(kind)}
        label={DEFAULT_LABEL}
        className="max-w-sm"
        value={rules.default}
        onChange={(event) => onChange(event.target.value)}
      />
    );
  }
  const options =
    kind === "boolean"
      ? ["true", "false"].map((value) => ({ value, label: value }))
      : listed.map(({ value, label }) => ({ value, label: label.trim() || value }));
  const gone = rules.default !== "" && !options.some((option) => option.value === rules.default);
  return (
    <SelectField
      label={DEFAULT_LABEL}
      className="max-w-sm"
      placeholder="None"
      value={rules.default}
      options={
        gone
          ? [...options, { value: rules.default, label: `${rules.default} (not in the list)` }]
          : options
      }
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

function Choices({
  type,
  choices,
  onChange,
}: {
  type: string;
  choices: RulesDraft["choices"];
  onChange: (choices: RulesDraft["choices"]) => void;
}) {
  const listRef = useRef<HTMLUListElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const full = choices.length >= FIELD_RULE_LIMITS.choices;

  /** Puts the focus in a choice's value once it is drawn. */
  const focus = (index: number) =>
    requestAnimationFrame(() => {
      const target = listRef.current?.querySelectorAll<HTMLInputElement>("[data-choice]")[index];
      (target ?? addRef.current)?.focus();
    });
  const add = () => {
    if (full) return;
    onChange([...choices, { value: "", label: "" }]);
    focus(choices.length);
  };
  const change = (index: number, update: Partial<RulesDraft["choices"][number]>) =>
    onChange(choices.map((choice, at) => (at === index ? { ...choice, ...update } : choice)));
  const onKeyDown = (event: KeyboardEvent, index: number) => {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    // Enter would save the form.
    event.preventDefault();
    if (index === choices.length - 1) add();
    else focus(index + 1);
  };
  const onPaste = (event: ClipboardEvent, index: number) => {
    const text = event.clipboardData.getData("text");
    if (!/[\r\n\t]/.test(text.trim())) return;
    const pasted = pastedChoices(text);
    if (pasted.length === 0) return;
    event.preventDefault();
    // An empty line is filled; one with a value stays.
    const from = choices[index]?.value.trim() ? index + 1 : index;
    const next = [...choices.slice(0, from), ...pasted, ...choices.slice(index + 1)];
    onChange(next.slice(0, FIELD_RULE_LIMITS.choices));
    focus(Math.min(from + pasted.length, FIELD_RULE_LIMITS.choices) - 1);
  };

  return (
    <Fieldset
      legend="Choices"
      legendClassName="text-sm font-medium text-neutral-800"
      className="space-y-2"
    >
      <p className="text-xs text-neutral-500">
        Only these values can be entered. A label is shown in place of the value. Paste a list, one
        value per line, to add several.
      </p>
      {choices.length > 0 && (
        <ul ref={listRef} className="max-h-72 space-y-1.5 overflow-y-auto p-0.5">
          {choices.map((choice, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the list has no ids, and the inputs hold no state of their own.
            <li key={index} className="flex items-center gap-2">
              <Input
                data-choice
                type={type}
                {...(type === "number" && { step: "any" })}
                aria-label={`Choice ${index + 1}`}
                placeholder="Value"
                maxLength={FIELD_RULE_LIMITS.choiceLength}
                value={choice.value}
                onChange={(event) => change(index, { value: event.target.value })}
                onKeyDown={(event) => onKeyDown(event, index)}
                onPaste={(event) => onPaste(event, index)}
                className="min-w-0 flex-1 py-1!"
              />
              <Input
                aria-label={`Label of choice ${index + 1}`}
                placeholder="Label (optional)"
                maxLength={FIELD_RULE_LIMITS.choiceLength}
                value={choice.label}
                onChange={(event) => change(index, { label: event.target.value })}
                onKeyDown={(event) => onKeyDown(event, index)}
                className="min-w-0 flex-1 py-1!"
              />
              <IconButton
                label={`Remove choice ${index + 1}`}
                className="p-1"
                onClick={() => {
                  onChange(choices.filter((_, at) => at !== index));
                  focus(Math.min(index, choices.length - 2));
                }}
              >
                <LuX className="size-4" aria-hidden />
              </IconButton>
            </li>
          ))}
        </ul>
      )}
      <Button ref={addRef} className="px-2 py-1 text-xs" disabled={full} onClick={add}>
        <LuPlus className="size-3.5" aria-hidden />
        Add choice
      </Button>
      {full && (
        <p className="text-xs text-neutral-500">
          A field can have at most {FIELD_RULE_LIMITS.choices} choices.
        </p>
      )}
    </Fieldset>
  );
}
