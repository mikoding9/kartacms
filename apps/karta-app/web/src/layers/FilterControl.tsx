/**
 * One column's filter on the Data tab and in the Export dialog (D-090, D-097):
 * equality, or for text contains or equals.
 */
import type { LayerAttribute } from "../api/types.ts";
import { Input, Select } from "../ui/index.tsx";
import { type ColumnFilter, type FilterInput, filterInput } from "./items.ts";

const PLACEHOLDER: Record<FilterInput, string> = {
  text: "",
  number: "=",
  boolean: "",
  date: "",
  timestamp: "e.g. 2026-01-31T12:00:00Z",
  uuid: "=",
};

export function FilterControl({
  attribute,
  label: name = attribute.name,
  filter,
  onChange,
  compact = false,
}: {
  attribute: LayerAttribute;
  /** Names the attribute; its column by default. */
  label?: string;
  filter: ColumnFilter | undefined;
  onChange: (filter: ColumnFilter) => void;
  /** Smaller, for a chip in the Data tab's filter bar (D-153). */
  compact?: boolean;
}) {
  const size = compact ? "h-7! py-0.5! text-xs!" : "";
  const input = filterInput(attribute);
  if (!input) return null;
  const label = `Filter ${name}`;
  const op = filter?.op ?? (input === "text" ? "contains" : "eq");
  const value = filter?.value ?? "";

  if (input === "boolean") {
    return (
      <Select
        aria-label={label}
        value={value}
        onValueChange={(next) => onChange({ op: "eq", value: next })}
        options={[
          { value: "", label: "Any" },
          { value: "true", label: "true" },
          { value: "false", label: "false" },
        ]}
        className={`min-w-24 ${size}`}
      />
    );
  }
  return (
    <div className="flex gap-1">
      {input === "text" && (
        <Select
          aria-label={`${label}: match`}
          value={op}
          onValueChange={(next) => onChange({ op: next === "eq" ? "eq" : "contains", value })}
          options={[
            { value: "contains", label: "contains" },
            { value: "eq", label: "equals" },
          ]}
          className={`w-auto min-w-0 ${size}`}
        />
      )}
      <Input
        aria-label={label}
        type={input === "date" ? "date" : "text"}
        inputMode={input === "number" ? "decimal" : undefined}
        placeholder={PLACEHOLDER[input]}
        value={value}
        onChange={(event) => onChange({ op, value: event.target.value })}
        className={compact ? `w-36! min-w-0 ${size}` : "min-w-24"}
      />
    </div>
  );
}
