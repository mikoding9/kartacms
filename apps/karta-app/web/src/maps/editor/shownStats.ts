/** A field's statistics from the features the map has loaded (D-205). */
import type { AttributeStats, LayerAttribute } from "../../api/types.ts";

type Value = AttributeStats["values"][number]["value"];

/** As many common values as the server gives. */
const TOP_VALUES = 50;

interface Loaded {
  id?: string | number | undefined;
  properties: Record<string, unknown> | null;
}

/** Null when no feature has a value. A feature cut by tiles comes more than once: its id counts. */
export function statsOf(
  features: readonly Loaded[],
  attribute: LayerAttribute,
  numeric: boolean,
  classes: number,
): AttributeStats | null {
  const seen = new Set<string | number>();
  const counts = new Map<Value, number>();
  let count = 0;
  let nulls = 0;
  for (const { id, properties } of features) {
    if (id !== undefined) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    count++;
    const value = (properties?.[attribute.name] ?? null) as Value;
    if (value === null) nulls++;
    else counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  if (counts.size === 0) return null;
  const values = [...counts]
    .sort(([a, n], [b, m]) => m - n || String(a).localeCompare(String(b)))
    .slice(0, TOP_VALUES)
    .map(([value, times]) => ({ value, count: times }));
  const stats: AttributeStats = { attribute, count, nulls, values };
  if (!numeric) return stats;
  const sorted = [...counts]
    .flatMap(([value, times]) => {
      const number = Number(value);
      return Number.isFinite(number) ? Array.from({ length: times }, () => number) : [];
    })
    .sort((a, b) => a - b);
  const min = sorted[0];
  const max = sorted.at(-1);
  if (min === undefined || max === undefined) return stats;
  const edges = Array.from({ length: classes - 1 }, (_, i) => (i + 1) / classes);
  return {
    ...stats,
    numeric: {
      min,
      max,
      breaks: {
        equalInterval: edges.map((part) => min + (max - min) * part),
        // As percentile_disc does.
        quantile: edges.map((part) => sorted[Math.ceil(part * sorted.length) - 1] as number),
      },
    },
  };
}
