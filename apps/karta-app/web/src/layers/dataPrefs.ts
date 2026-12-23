/**
 * What the Data tab remembers per browser (D-153): where the table and the map
 * split, whether the map is shown, the row density, and each layer's column
 * widths. Hidden columns use the shared table store (ui/DataTable.tsx).
 */
import { useState } from "react";

export const SPLIT_KEY = "karta.data.split";
export const MAP_KEY = "karta.data.map";
export const DENSITY_KEY = "karta.data.density";
export const widthsKey = (layerId: string) => `karta.data.${layerId}.widths`;

/** The table's share of the width, in percent. */
export const SPLIT_MIN = 30;
export const SPLIT_MAX = 75;
export const SPLIT_DEFAULT = 55;

export type Density = "compact" | "comfortable";

function read<T>(key: string, parse: (raw: string) => T | undefined, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : (parse(raw) ?? fallback);
  } catch {
    return fallback;
  }
}

function write(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage off: the choice lasts for this page only.
  }
}

/** A value kept in localStorage as text. */
function useStored<T>(
  key: string,
  parse: (raw: string) => T | undefined,
  serialise: (value: T) => string,
  fallback: T,
): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() => read(key, parse, fallback));
  return [
    value,
    (next) => {
      setValue(next);
      write(key, serialise(next));
    },
  ];
}

export const clampSplit = (value: number) =>
  Math.round(Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, value)));

export function useSplit() {
  return useStored(
    SPLIT_KEY,
    (raw) => {
      const value = Number(raw);
      return Number.isFinite(value) ? clampSplit(value) : undefined;
    },
    String,
    SPLIT_DEFAULT,
  );
}

export function useMapShown() {
  return useStored(
    MAP_KEY,
    (raw) => raw !== "hidden",
    (shown) => (shown ? "shown" : "hidden"),
    true,
  );
}

export function useDensity() {
  return useStored<Density>(
    DENSITY_KEY,
    (raw) => (raw === "comfortable" ? "comfortable" : "compact"),
    (density) => density,
    "compact",
  );
}

/** Column widths in pixels, by column id. */
export function useColumnWidths(layerId: string) {
  return useStored<Record<string, number>>(
    widthsKey(layerId),
    (raw) => {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return undefined;
      return Object.fromEntries(
        Object.entries(parsed).filter(
          (entry): entry is [string, number] =>
            typeof entry[1] === "number" && Number.isFinite(entry[1]),
        ),
      );
    },
    JSON.stringify,
    {},
  );
}
