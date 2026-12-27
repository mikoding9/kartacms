/**
 * A dialog that builds one filter with the Data tab's chips (D-163): for a
 * layer on a map (D-175) and for a drawing of a style (D-229). Apply hands the
 * rule to the caller; nothing is saved here. A rule that chips can't say, made
 * through the API, is shown in words and can only be kept or removed.
 */
import { describeRowRule, type RowRule } from "@karta/job-types/row-rule";
import { useMemo, useState } from "react";
import type { Layer, LayerAttribute } from "../api/types.ts";
import { Button, FormDialog } from "../ui/index.tsx";
import { FilterBar } from "./FilterBar.tsx";
import { type Filters, filterRule, filtersOf, isComplete, NO_FILTERS } from "./filters.ts";

export function RuleFilterDialog({
  title,
  description,
  layer,
  attributes,
  rule,
  problemOf,
  empty = "All rows.",
  onClose,
  onApply,
}: {
  title: string;
  description: string;
  /** For the attributes' labels. */
  layer: Pick<Layer, "attributes" | "fields">;
  /** What can be filtered by: without the geometry. */
  attributes: LayerAttribute[];
  rule: RowRule | null;
  /** Why a rule that is valid can't be used here; null when it can. */
  problemOf: (rule: RowRule) => string | null;
  /** What is said while there is no filter. */
  empty?: string;
  onClose: () => void;
  onApply: (rule: RowRule | null) => void;
}) {
  const [filters, setFilters] = useState<Filters | null>(() =>
    rule ? filtersOf(rule, attributes) : NO_FILTERS,
  );
  const checked = useMemo(
    () => filterRule(filters ?? NO_FILTERS, attributes),
    [filters, attributes],
  );
  const unfinished = filters?.chips.some((chip) => !isComplete(chip)) ?? false;
  const refused = checked.rule ? problemOf(checked.rule) : null;

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={title}
      description={description}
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
            {filters.chips.length === 0 && <p className="text-sm text-neutral-500">{empty}</p>}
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
