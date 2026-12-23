/** A style document's own legend settings (D-161), read and written in the editors' drafts. Pure. */
import type { StyleSpec } from "../api/types.ts";
import type { LegendSettings } from "../legend/types.ts";

export const LEGEND_KEY = "karta:legend";

type Metadata = StyleSpec["metadata"];

/** The metadata with these legend settings, or without any; undefined once nothing is left. */
export function legendMetadata(metadata: Metadata, settings: LegendSettings | null): Metadata {
  const { [LEGEND_KEY]: _old, ...rest } = metadata ?? {};
  if (settings) return { ...rest, [LEGEND_KEY]: settings };
  return Object.keys(rest).length > 0 ? rest : undefined;
}

/** The style with these legend settings, or without any. Its layers are left as they are. */
export function withLegend(spec: StyleSpec, settings: LegendSettings | null): StyleSpec {
  const { metadata: _old, ...rest } = spec;
  const metadata = legendMetadata(spec.metadata, settings);
  return metadata ? { ...rest, metadata } : rest;
}

export interface LegendChange {
  hidden?: boolean;
  title?: string;
  /** One row's label; an empty one brings the default back. */
  label?: { key: string; text: string };
}

/**
 * The settings after a change: texts trimmed, empty ones left out, and labels
 * whose row is gone dropped. Null when nothing is set.
 */
export function changeLegend(
  current: LegendSettings | null,
  change: LegendChange,
  rowKeys: readonly string[],
): LegendSettings | null {
  const hidden = change.hidden ?? current?.hidden === true;
  const title = (change.title ?? current?.title ?? "").trim();
  const labels = new Map(Object.entries(current?.labels ?? {}));
  if (change.label) labels.set(change.label.key, change.label.text);
  const rows = new Set(rowKeys);
  const kept = [...labels].flatMap(([key, text]) => {
    const trimmed = text.trim();
    return rows.has(key) && trimmed !== "" ? [[key, trimmed] as const] : [];
  });
  if (!hidden && title === "" && kept.length === 0) return null;
  return {
    ...(hidden && { hidden: true as const }),
    ...(title !== "" && { title }),
    ...(kept.length > 0 && { labels: Object.fromEntries(kept) }),
  };
}
