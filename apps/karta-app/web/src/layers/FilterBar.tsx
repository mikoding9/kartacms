/**
 * Layer detail › Data: the filters as chips above the table (D-153). "Add filter"
 * lists the columns that can be filtered (D-090: equality, or for text contains
 * or equals); each chip holds its column's control and a remove button. The Data
 * tab applies them once typing settles.
 */
import { Menu } from "@base-ui/react/menu";
import { useEffect, useRef, useState } from "react";
import { LuFilter, LuPlus, LuX } from "react-icons/lu";
import type { Layer, LayerAttribute } from "../api/types.ts";
import { IconButton } from "../ui/index.tsx";
import { FieldName } from "./FieldName.tsx";
import { FilterControl } from "./FilterControl.tsx";
import { distinctLabel } from "./fieldText.ts";
import { type ColumnFilter, type Filters, filterInput } from "./items.ts";
import { cx } from "./shared.tsx";

export function FilterBar({
  layer,
  attributes,
  filters,
  onChange,
  onRemove,
}: {
  /** For the attributes' labels. */
  layer: Pick<Layer, "attributes" | "fields">;
  attributes: LayerAttribute[];
  filters: Filters;
  onChange: (name: string, filter: ColumnFilter) => void;
  onRemove: (name: string) => void;
}) {
  const filterable = attributes.filter((attribute) => filterInput(attribute) !== null);
  const chosen = filterable.filter((attribute) => attribute.name in filters);
  const free = filterable.filter((attribute) => !(attribute.name in filters));

  // A new chip takes the focus, so the value can be typed at once.
  const [added, setAdded] = useState<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (!added) return;
    const control = listRef.current?.querySelector<HTMLElement>(
      // The value's control: a text filter's operator comes before it.
      `[data-filter="${CSS.escape(added)}"] [aria-label^="Filter "]:not([aria-label$=": match"])`,
    );
    control?.focus();
    setAdded(null);
  }, [added]);

  const add = (attribute: LayerAttribute) => {
    const input = filterInput(attribute);
    onChange(attribute.name, { op: input === "text" ? "contains" : "eq", value: "" });
    setAdded(attribute.name);
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Menu.Root>
        <Menu.Trigger
          disabled={free.length === 0}
          className={cx(
            "inline-flex h-8 items-center gap-1.5 rounded-md border border-dashed border-neutral-300 bg-surface px-2.5 text-sm font-medium text-neutral-700",
            "hover:border-neutral-400 hover:text-neutral-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-600",
            "disabled:cursor-not-allowed disabled:opacity-50",
          )}
        >
          {chosen.length === 0 ? (
            <LuFilter className="size-3.5" aria-hidden />
          ) : (
            <LuPlus className="size-3.5" aria-hidden />
          )}
          Add filter
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner sideOffset={6} align="start" className="z-50 outline-none">
            <Menu.Popup className="max-h-80 min-w-44 overflow-y-auto rounded-md border border-neutral-200 bg-surface py-1 shadow-lg outline-none">
              {free.map((attribute) => (
                <Menu.Item
                  key={attribute.name}
                  aria-label={distinctLabel(layer, attribute.name)}
                  onClick={() => add(attribute)}
                  className="flex cursor-default items-center justify-between gap-4 px-3 py-1.5 text-sm outline-none select-none data-highlighted:bg-neutral-100"
                >
                  <FieldName name={attribute.name} label={distinctLabel(layer, attribute.name)} />
                  <span className="text-xs text-neutral-500">{attribute.type}</span>
                </Menu.Item>
              ))}
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
      {chosen.length > 0 && (
        <ul ref={listRef} aria-label="Filters" className="flex flex-wrap items-center gap-2">
          {chosen.map((attribute) => (
            <li
              key={attribute.name}
              data-filter={attribute.name}
              className="inline-flex items-center gap-1.5 rounded-md border border-primary-200 bg-primary-50 py-0.5 pr-0.5 pl-2 text-sm"
            >
              <FieldName
                name={attribute.name}
                label={distinctLabel(layer, attribute.name)}
                className="text-xs text-primary-900"
              />
              <FilterControl
                attribute={attribute}
                label={distinctLabel(layer, attribute.name)}
                filter={filters[attribute.name]}
                onChange={(filter) => onChange(attribute.name, filter)}
                compact
              />
              <IconButton
                label={`Remove filter on ${distinctLabel(layer, attribute.name)}`}
                onClick={() => onRemove(attribute.name)}
                className="p-1! text-primary-800!"
              >
                <LuX className="size-3.5" aria-hidden />
              </IconButton>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
