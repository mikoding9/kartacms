/**
 * What the charts on the page show now, by their block's id: their values in
 * order, with the colour each has (D-233). A chart tells it, and the map
 * editor's settings of that chart read it, so that the two never differ.
 */
import type { DataValue } from "@karta/job-types/map-data";
import { useEffect, useSyncExternalStore } from "react";

export interface ShownPart {
  value: DataValue;
  /** Any CSS colour: one of Karta's own is a variable. */
  colour: string;
}

const charts = new Map<string, readonly ShownPart[]>();
const listeners = new Set<() => void>();
const tell = () => {
  for (const listener of listeners) listener();
};

export function useTellShown(id: string, parts: readonly ShownPart[]) {
  const key = JSON.stringify(parts.map(({ value, colour }) => ({ value, colour })));
  useEffect(() => {
    const told = JSON.parse(key) as ShownPart[];
    charts.set(id, told);
    tell();
    return () => {
      // Another drawing of the same block may have told since.
      if (charts.get(id) !== told) return;
      charts.delete(id);
      tell();
    };
  }, [id, key]);
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** Undefined while the chart isn't drawn: folded, or not on this screen. */
export const useShown = (id: string) => useSyncExternalStore(subscribe, () => charts.get(id));
