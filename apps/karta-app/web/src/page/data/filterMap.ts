/**
 * Puts a visitor's choices on the drawn map (D-213): each layer's own filter, and
 * the same rule that the totals follow. Loaded with the first choice.
 */
import { type Choices, choiceRules } from "@karta/job-types/map-data";
import type { MapDesign } from "@karta/job-types/map-design";
import {
  HIDE_ALL,
  joinFilters,
  type MapFilterExpression,
  type MapFilterLayer,
  mapFilterExpression,
} from "@karta/job-types/map-filter";
import type { RowRule } from "@karta/job-types/row-rule";
import type { FilterSpecification, Map as MapLibreMap, StyleSpecification } from "maplibre-gl";

/** By layer id, from `metadata["karta:filterFields"]`. */
export type FilterFields = Record<string, MapFilterLayer>;

/** What the choices ask of one layer; undefined for nothing. */
export function choiceExpression(
  design: MapDesign | null,
  choices: Choices,
  layerId: string,
  fields: MapFilterLayer | undefined,
): MapFilterExpression | undefined {
  if (!fields) return undefined;
  const { rules } = choiceRules(design, choices, { id: layerId, attributes: fields.attributes });
  const [first, ...rest] = rules;
  if (!first) return undefined;
  const rule: RowRule = rest.length > 0 ? { all: [first, ...rest] } : first;
  const made = mapFilterExpression(rule, fields);
  // Nothing rather than rows that the totals leave out.
  return made.ok ? made.expression : HIDE_ALL;
}

export function filterMap(
  map: MapLibreMap,
  style: StyleSpecification,
  layers: readonly { layerId: string; styleLayerIds: readonly string[] }[],
  design: MapDesign | null,
  choices: Choices,
  fields: FilterFields,
): void {
  const own = new Map(style.layers.map((layer) => [layer.id, layer]));
  for (const { layerId, styleLayerIds } of layers) {
    if (!fields[layerId]) continue;
    const wanted = choiceExpression(design, choices, layerId, fields[layerId]);
    for (const id of styleLayerIds) {
      const layer = own.get(id);
      if (!layer || layer.type === "background" || !map.getLayer(id)) continue;
      const before = "filter" in layer ? layer.filter : undefined;
      const next = wanted ? joinFilters(before, wanted) : before;
      map.setFilter(id, (next as FilterSpecification | undefined) ?? null);
    }
  }
}
