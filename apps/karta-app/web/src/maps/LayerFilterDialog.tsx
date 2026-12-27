/**
 * The filter of a layer on a map (D-175), with the Data tab's chips. It goes into
 * the draft; Save sends it. The dialog itself is shared with a style's drawings
 * (layers/RuleFilterDialog.tsx).
 */
import type { RowRule } from "@karta/job-types/row-rule";
import { useMemo } from "react";
import { RuleFilterDialog } from "../layers/RuleFilterDialog.tsx";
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
  return (
    <RuleFilterDialog
      title={`Filter “${layer.title}” on this map`}
      description="Only matching rows show on this map. This is not a permission: people who can open the map can still read the other rows."
      layer={{ attributes: layer.attributes, fields: layer.fields ?? [] }}
      attributes={attributes}
      rule={rule}
      problemOf={(checked) => filterProblem(checked, layer)}
      onClose={onClose}
      onApply={onApply}
    />
  );
}
