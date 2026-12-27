/** Which values of a gradient's stops have room under its bar (D-233). */
import type { LegendGradient } from "./types.ts";

/** Between two texts. */
const GAP = 6;

/**
 * The marks between the first and the last that fit, from the left. The first text
 * begins at the bar's start and the last one ends at its end; the others are centred.
 */
export function middleMarks(
  marks: LegendGradient["marks"],
  width: number,
  measure: (text: string) => number,
): { at: number; text: string }[] {
  const [first, ...rest] = marks ?? [];
  const last = rest.pop();
  if (!first || !last) return [];
  let used = measure(first.text);
  const end = width - measure(last.text);
  return rest.filter(({ at, text }) => {
    const size = measure(text);
    const left = at * width - size / 2;
    if (left < used + GAP || left + size > end - GAP) return false;
    used = left + size;
    return true;
  });
}
