/** The order of a drawing's categories, which is also the legend's (D-233). Pure. */
import type { Category, CategoryValue } from "./model.ts";

const text = new Intl.Collator(undefined, { numeric: true });
const isNumber = (value: CategoryValue) =>
  typeof value === "number" || (value.trim() !== "" && Number.isFinite(Number(value)));

/** Smallest first where all of them are numbers, else by text, in which 2 also comes before 10. */
export function sortedByValue(categories: readonly Category[]): Category[] {
  const numbers = categories.every(({ value }) => isNumber(value));
  return categories.toSorted((a, b) =>
    numbers ? Number(a.value) - Number(b.value) : text.compare(String(a.value), String(b.value)),
  );
}

/** Those that were there before in their order, then the new ones as they come. */
export function inOrderOf(categories: readonly Category[], before: readonly Category[]) {
  const places = new Map(before.map(({ value }, index) => [String(value), index]));
  const place = ({ value }: Category) => places.get(String(value)) ?? before.length;
  return categories.toSorted((a, b) => place(a) - place(b));
}

/** The one at `from` moved to `to`. */
export function moved(categories: readonly Category[], from: number, to: number): Category[] {
  const item = categories[from];
  return item ? categories.toSpliced(from, 1).toSpliced(to, 0, item) : [...categories];
}
