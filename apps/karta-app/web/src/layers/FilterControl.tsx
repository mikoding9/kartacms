/**
 * One filter chip's operator and value (D-163), on the Data tab and in the Export
 * dialog: the operators and the inputs follow the attribute's type.
 */
import type { AttributeKind } from "@karta/job-types/row-rule";
import { Input, Select } from "../ui/index.tsx";
import {
  type Chip,
  type ChipOp,
  chipOpLabel,
  chipOps,
  chipTakesList,
  chipTakesNoValue,
} from "./filters.ts";

const SIZE = "h-7! py-0.5! text-xs!";

export function FilterControl({
  chip,
  kind,
  label,
  describedBy,
  invalid,
  onChange,
}: {
  chip: Chip;
  kind: AttributeKind;
  /** Names the chip, e.g. "Filter Area". */
  label: string;
  /** The id of the chip's help and error. */
  describedBy: string | undefined;
  invalid: boolean;
  onChange: (chip: Chip) => void;
}) {
  const ops = chipOps(kind);
  // A column that changed type may no longer offer the chip's operator: still show it.
  const offered = ops.includes(chip.op) ? ops : [chip.op, ...ops];
  const value = { kind, describedBy, invalid, list: chipTakesList(chip.op) };
  return (
    <>
      <Select<ChipOp>
        aria-label={`${label}: match`}
        value={chip.op}
        onValueChange={(op) => onChange({ ...chip, op })}
        options={offered.map((op) => ({ value: op, label: chipOpLabel(op, kind) }))}
        className={`w-auto! min-w-0 ${SIZE}`}
      />
      {!chipTakesNoValue(chip.op) && (
        <ValueInput
          {...value}
          label={label}
          value={chip.value}
          onChange={(next) => onChange({ ...chip, value: next })}
        />
      )}
      {chip.op === "between" && (
        <>
          <span className="text-xs text-primary-900" aria-hidden>
            and
          </span>
          <ValueInput
            {...value}
            label={`${label}: to`}
            value={chip.to ?? ""}
            onChange={(to) => onChange({ ...chip, to })}
          />
        </>
      )}
    </>
  );
}

function ValueInput({
  kind,
  list,
  label,
  value,
  describedBy,
  invalid,
  onChange,
}: {
  kind: AttributeKind;
  list: boolean;
  label: string;
  value: string;
  describedBy: string | undefined;
  invalid: boolean;
  onChange: (value: string) => void;
}) {
  if (kind === "boolean") {
    return (
      <Select
        aria-label={label}
        aria-describedby={describedBy}
        invalid={invalid}
        value={value}
        placeholder="Choose"
        onValueChange={onChange}
        options={[
          { value: "true", label: "true" },
          { value: "false", label: "false" },
        ]}
        className={`w-auto! min-w-24 ${SIZE}`}
      />
    );
  }
  const time = kind === "timestamp" || kind === "timestamptz";
  // Numbers stay text, not a NumberField: a filter's value is kept as typed.
  const type = list ? "text" : kind === "date" ? "date" : time ? "datetime-local" : "text";
  return (
    <Input
      aria-label={label}
      aria-describedby={describedBy}
      aria-invalid={invalid || undefined}
      type={type}
      step={time && !list ? 1 : undefined}
      inputMode={kind === "number" && !list ? "decimal" : undefined}
      placeholder={list ? "a, b, c" : undefined}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      className={`${time ? "w-48!" : "w-36!"} max-w-full min-w-0 ${SIZE}`}
    />
  );
}
