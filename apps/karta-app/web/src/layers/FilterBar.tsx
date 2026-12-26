/**
 * The filters as chips (D-153, D-163), above the Data tab's table and in the Export
 * dialog. "Add filter" lists the layer's attributes, and one can have several
 * chips; each holds its operator, its value and a remove button, and says why
 * when the value does not fit. From two chips on, "Match all" or "Match any" says
 * how they combine. The Data tab applies them once typing settles.
 */
import { Menu } from "@base-ui/react/menu";
import { attributeKind } from "@karta/job-types/row-rule";
import { useEffect, useId, useRef, useState } from "react";
import { LuFilter, LuPlus, LuX } from "react-icons/lu";
import type { Layer, LayerAttribute } from "../api/types.ts";
import { kindOf } from "../permissions/ruleDraft.ts";
import { IconButton, Select } from "../ui/index.tsx";
import { FieldName } from "./FieldName.tsx";
import { FilterControl } from "./FilterControl.tsx";
import { distinctLabel, KIND_TEXT } from "./fieldText.ts";
import {
  type Chip,
  chipTakesList,
  chipTakesNoValue,
  type FilterRule,
  type Filters,
  newChip,
  withoutChip,
} from "./filters.ts";
import { cx } from "./shared.tsx";

export function FilterBar({
  layer,
  attributes,
  filters,
  checked,
  onChange,
  onRemove = (id) => onChange(withoutChip(filters, id)),
}: {
  /** For the attributes' labels. */
  layer: Pick<Layer, "attributes" | "fields">;
  /** Without the geometry. */
  attributes: LayerAttribute[];
  filters: Filters;
  /** What `filterRule` said about these filters. */
  checked: FilterRule;
  onChange: (filters: Filters) => void;
  onRemove?: (id: string) => void;
}) {
  const { chips } = filters;

  // A new chip takes the focus, so the value can be typed at once.
  const [added, setAdded] = useState<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (!added) return;
    const chip = listRef.current?.querySelector(`[data-filter="${CSS.escape(added)}"]`);
    // The value's control; the operator comes before it, and stands in without one.
    const control =
      chip?.querySelector<HTMLElement>('[aria-label^="Filter "]:not([aria-label$=": match"])') ??
      chip?.querySelector<HTMLElement>('[aria-label$=": match"]');
    control?.focus();
    setAdded(null);
  }, [added]);

  const add = (attribute: LayerAttribute) => {
    const chip = newChip(attribute);
    onChange({ ...filters, chips: [...chips, chip] });
    setAdded(chip.id);
  };

  return (
    <div className="flex min-w-0 flex-wrap items-start gap-2">
      <Menu.Root>
        <Menu.Trigger
          disabled={attributes.length === 0}
          className={cx(
            "inline-flex h-8 items-center gap-1.5 rounded-md border border-dashed border-neutral-300 bg-surface px-2.5 text-sm font-medium text-neutral-700",
            "hover:border-neutral-400 hover:text-neutral-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-600",
            "disabled:cursor-not-allowed disabled:opacity-50",
          )}
        >
          {chips.length === 0 ? (
            <LuFilter className="size-3.5" aria-hidden />
          ) : (
            <LuPlus className="size-3.5" aria-hidden />
          )}
          Add filter
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner sideOffset={6} align="start" className="z-50 outline-none">
            <Menu.Popup className="max-h-80 min-w-44 overflow-y-auto rounded-md border border-neutral-200 bg-surface py-1 shadow-lg outline-none">
              {attributes.map((attribute) => (
                <Menu.Item
                  key={attribute.name}
                  aria-label={distinctLabel(layer, attribute.name)}
                  onClick={() => add(attribute)}
                  className="flex cursor-default items-center justify-between gap-4 px-3 py-1.5 text-sm outline-none select-none data-highlighted:bg-neutral-100"
                >
                  <FieldName name={attribute.name} label={distinctLabel(layer, attribute.name)} />
                  <span className="text-xs text-neutral-500" title={attribute.type}>
                    {KIND_TEXT[attributeKind(attribute.type)]}
                  </span>
                </Menu.Item>
              ))}
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
      {chips.length > 1 && (
        <Select<Filters["match"]>
          aria-label="How filters combine"
          value={filters.match}
          onValueChange={(match) => onChange({ ...filters, match })}
          options={[
            { value: "all", label: "Match all" },
            { value: "any", label: "Match any" },
          ]}
          className="h-8! w-auto!"
        />
      )}
      {chips.length > 0 && (
        <ul
          ref={listRef}
          aria-label="Filters"
          className="flex min-w-0 max-w-full flex-wrap items-start gap-2"
        >
          {chips.map((chip, index) => {
            const label = distinctLabel(layer, chip.attr);
            // A second chip on the same attribute gets a number, so each has its own name.
            const before = chips.slice(0, index).filter((other) => other.attr === chip.attr).length;
            return (
              <FilterChip
                key={chip.id}
                chip={chip}
                label={label}
                name={before === 0 ? label : `${label} (${before + 1})`}
                attributes={attributes}
                error={checked.errors.get(chip.id)}
                onChange={(next) =>
                  onChange({
                    ...filters,
                    chips: chips.map((other) => (other.id === next.id ? next : other)),
                  })
                }
                onRemove={() => onRemove(chip.id)}
              />
            );
          })}
        </ul>
      )}
      {checked.problem && (
        <p role="alert" className="w-full text-xs text-red-700">
          {checked.problem}
        </p>
      )}
    </div>
  );
}

function FilterChip({
  chip,
  label,
  name,
  attributes,
  error,
  onChange,
  onRemove,
}: {
  chip: Chip;
  label: string;
  /** The label, told apart from other chips on the same attribute. */
  name: string;
  attributes: LayerAttribute[];
  error: string | undefined;
  onChange: (chip: Chip) => void;
  onRemove: () => void;
}) {
  const id = useId();
  const kind = kindOf(attributes, chip.attr);
  const help = chipTakesNoValue(chip.op)
    ? null
    : chipTakesList(chip.op)
      ? "Commas separate values, so a value cannot contain one."
      : kind === "timestamptz"
        ? `In your time zone (${Intl.DateTimeFormat().resolvedOptions().timeZone}).`
        : null;
  return (
    <li
      data-filter={chip.id}
      className={cx(
        "max-w-full rounded-md border py-0.5 pr-0.5 pl-2 text-sm",
        error ? "border-red-300 bg-surface" : "border-primary-200 bg-primary-50",
      )}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <FieldName name={chip.attr} label={label} className="text-xs text-primary-900" />
        <FilterControl
          chip={chip}
          kind={kind}
          label={`Filter ${name}`}
          describedBy={help || error ? id : undefined}
          invalid={error !== undefined}
          onChange={onChange}
        />
        <IconButton
          label={`Remove filter on ${name}`}
          onClick={onRemove}
          className="p-1! text-primary-800!"
        >
          <LuX className="size-3.5" aria-hidden />
        </IconButton>
      </div>
      {(help || error) && (
        <div id={id} className="max-w-80 pr-1.5 pb-0.5 text-xs">
          {help && <p className="text-neutral-600">{help}</p>}
          {error && (
            <p role="alert" className="text-red-700">
              {error}
            </p>
          )}
        </div>
      )}
    </li>
  );
}
