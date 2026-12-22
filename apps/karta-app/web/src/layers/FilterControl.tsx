/**
 * One column's filter on the Data tab and in the Export dialog (D-090, D-097):
 * equality, or for text contains or equals.
 */
import type { LayerAttribute } from "../api/types.ts";
import { type ColumnFilter, type FilterInput, filterInput } from "./items.ts";
import { cx } from "./shared.tsx";

const INPUT =
  "w-full min-w-24 rounded border border-neutral-300 bg-surface px-2 py-1 text-xs text-neutral-900 " +
  "focus:border-primary-600 focus:outline-2 focus:outline-primary-600/30";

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
  filter,
  onChange,
}: {
  attribute: LayerAttribute;
  filter: ColumnFilter | undefined;
  onChange: (filter: ColumnFilter) => void;
}) {
  const input = filterInput(attribute);
  if (!input) return null;
  const label = `Filter ${attribute.name}`;
  const op = filter?.op ?? (input === "text" ? "contains" : "eq");
  const value = filter?.value ?? "";

  if (input === "boolean") {
    return (
      <select
        aria-label={label}
        value={value}
        onChange={(event) => onChange({ op: "eq", value: event.target.value })}
        className={INPUT}
      >
        <option value="">Any</option>
        <option value="true">true</option>
        <option value="false">false</option>
      </select>
    );
  }
  return (
    <div className="flex gap-1">
      {input === "text" && (
        <select
          aria-label={`${label}: match`}
          value={op}
          onChange={(event) =>
            onChange({ op: event.target.value === "eq" ? "eq" : "contains", value })
          }
          className={cx(INPUT, "w-auto min-w-0")}
        >
          <option value="contains">contains</option>
          <option value="eq">equals</option>
        </select>
      )}
      <input
        aria-label={label}
        type={input === "date" ? "date" : "text"}
        inputMode={input === "number" ? "decimal" : undefined}
        placeholder={PLACEHOLDER[input]}
        value={value}
        onChange={(event) => onChange({ op, value: event.target.value })}
        className={INPUT}
      />
    </div>
  );
}
