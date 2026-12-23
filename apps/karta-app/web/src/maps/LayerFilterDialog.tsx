/**
 * The filter of a layer on a map (D-175), with the Data tab's chips. It goes into
 * the draft; Save sends it. A rule that chips can't say, made through the API, is
 * shown in words and can only be kept or removed.
 */
import { describeRowRule, type RowRule } from "@karta/job-types/row-rule";
import { useMemo, useState } from "react";
import { FilterBar } from "../layers/FilterBar.tsx";
import { type Filters, filterRule, filtersOf, isComplete, NO_FILTERS } from "../layers/filters.ts";
import { Button, FormDialog } from "../ui/index.tsx";
import { type FilterableLayer, filterAttributes, filterProblem } from "./layerFilter.ts";

export function LayerFilterDialog({
  layer,
  rule,
  onClose,
  onApply,
}: {
  layer: FilterableLayer;
  rule: RowRule | null;
  onClose: () => void;
  onApply: (rule: RowRule | null) => void;
}) {
  const attributes = useMemo(() => filterAttributes(layer), [layer]);
  const [filters, setFilters] = useState<Filters | null>(() =>
    rule ? filtersOf(rule, attributes) : NO_FILTERS,
  );
  const checked = useMemo(
    () => filterRule(filters ?? NO_FILTERS, attributes),
    [filters, attributes],
  );
  const unfinished = filters?.chips.some((chip) => !isComplete(chip)) ?? false;
  const refused = checked.rule ? filterProblem(checked.rule, layer) : null;

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`Filter “${layer.title}” on this map`}
      description="Only matching rows show on this map. This is not a permission: people who can open the map can still read the other rows."
      submitLabel="Apply"
      submitDisabled={
        filters === null ||
        unfinished ||
        checked.errors.size > 0 ||
        checked.problem !== null ||
        refused !== null
      }
      onSubmit={() => onApply(checked.rule)}
    >
      {filters === null && rule ? (
        <div className="space-y-2 text-sm text-neutral-700">
          <p>{describeRowRule(rule)}</p>
          <p className="text-neutral-500">
            This filter was made through the API and can't be changed here.
          </p>
          <Button onClick={() => setFilters(NO_FILTERS)}>Start a new filter</Button>
        </div>
      ) : (
        filters && (
          <>
            {filters.chips.length === 0 && <p className="text-sm text-neutral-500">All rows.</p>}
            <FilterBar
              layer={{ attributes: layer.attributes, fields: layer.fields ?? [] }}
              attributes={attributes}
              filters={filters}
              checked={checked}
              onChange={setFilters}
            />
            {unfinished && (
              <p className="text-xs text-neutral-500">Fill in or remove each filter to apply.</p>
            )}
            {refused && (
              <p role="alert" className="text-xs text-red-700">
                {refused}
              </p>
            )}
          </>
        )
      )}
    </FormDialog>
  );
}
