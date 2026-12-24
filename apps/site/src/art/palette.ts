/* The brand's hues, light to dark, and a small random that always gives the same picture. */
export const WHEAT = "#e8c98a";
export const OCHRE = "#d9a441";
export const SAGE = "#7c8a4e";
export const CLAY = "#8c4a26";
export const MOSS = "#3f4a2a";
export const SOIL = "#4a2e1f";
export const SAND = "#f1e9da";
export const HUES = [WHEAT, OCHRE, SAGE, CLAY, MOSS, SOIL];

export function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

/** One of a list. */
export const pick = <T>(next: () => number, list: readonly T[]) =>
  list[Math.floor(next() * list.length)] as T;

export const round = (value: number) => Math.round(value * 10) / 10;
