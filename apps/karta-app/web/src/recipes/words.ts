/**
 * A recipe in words (D-253): each step as a phrase, the whole as one sentence, and a
 * title from it. The words follow the order of the steps, since each works on the
 * result of the one before.
 */
import type { Recipe, RecipeStat, RecipeStep } from "@karta/job-types/recipe";
import type { RuleAttribute } from "@karta/job-types/row-rule";
import { ruleInWords } from "../permissions/ruleDraft.ts";

export type Tool = RecipeStep["tool"];

/** The name that a step has on screen and in an error ("Step 3 (clip)"), and what it does. */
export const TOOLS: Record<Tool, { label: string; help: string }> = {
  filter: { label: "Filter", help: "Keep only the features whose values match." },
  select: {
    label: "Select by place",
    help: "Keep the features that are near, inside or touching those of another layer.",
  },
  buffer: { label: "Buffer", help: "Draw the area within a distance of each feature." },
  clip: { label: "Clip", help: "Keep only the parts that lie inside the areas of another layer." },
  erase: { label: "Erase", help: "Cut away the parts that lie inside the areas of another layer." },
  join: {
    label: "Join",
    help: "Add values or counts from the features of another layer in the same place.",
  },
  dissolve: { label: "Dissolve", help: "Merge the features that have the same value into one." },
};

/** In the order they are offered. */
export const TOOL_ORDER: readonly Tool[] = [
  "select",
  "filter",
  "buffer",
  "clip",
  "erase",
  "join",
  "dissolve",
];

/** For a source that the reader may not open: neither its title nor its id is told. */
export const HIDDEN_LAYER = "a layer you can't open";

export type NameOf = (layerId: string) => string;

/** "500 m", "2 km", "1.5 km". */
export function distanceText(metres: number): string {
  const [value, unit] = metres >= 1000 ? [metres / 1000, "km"] : [metres, "m"];
  return `${value.toLocaleString("en", { maximumFractionDigits: 3 })} ${unit}`;
}

/** "a", "a and b", "a, b and c". */
export function listText(items: readonly string[]): string {
  return items.length < 2
    ? (items[0] ?? "")
    : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

const STAT_WORDS: Record<Exclude<RecipeStat["op"], "count">, string> = {
  sum: "the sum",
  avg: "the average",
  min: "the lowest",
  max: "the highest",
};

const statText = (stat: RecipeStat) =>
  stat.op === "count" ? "a count" : `${STAT_WORDS[stat.op]} of ${stat.field ?? "a field"}`;

interface Words {
  nameOf: NameOf;
  /** The fields of the layers, for the times in a rule. */
  attributesOf?: ((layerId: string) => readonly RuleAttribute[]) | undefined;
  /** Left out of a title. */
  withRules?: boolean;
}

/** A step as words after a noun: "within 2 km of Flood zones". */
function phrase(step: RecipeStep, words: Words, source: string): string {
  const { nameOf, attributesOf = () => [], withRules = true } = words;
  const other = (step: { layer: string; where?: Parameters<typeof ruleInWords>[0] }) =>
    nameOf(step.layer) +
    (step.where && withRules
      ? ` (only where ${ruleInWords(step.where, attributesOf(step.layer))})`
      : "");
  switch (step.tool) {
    case "filter":
      return withRules ? `where ${ruleInWords(step.where, attributesOf(source))}` : "that match";
    case "buffer":
      return `with the area up to ${distanceText(step.distance)} around each`;
    case "clip":
      return `cut to ${other(step)}`;
    case "erase":
      return `without the parts inside ${other(step)}`;
    case "select": {
      const not = step.keep === "others";
      switch (step.relation) {
        case "near":
          return `${not ? "not " : ""}within ${distanceText(step.distance ?? 0)} of ${other(step)}`;
        case "within":
          return `${not ? "not " : ""}inside ${other(step)}`;
        case "contains":
          return `that ${not ? "don't " : ""}contain ${other(step)}`;
        default:
          return `that ${not ? "don't " : ""}touch ${other(step)}`;
      }
    }
    case "join": {
      const added = (step.take ?? []).map((item) => item.field);
      const counted = (step.stats ?? []).map(statText);
      const what = listText([...added, ...counted]) || "nothing";
      const where = {
        near: `within ${distanceText(step.distance ?? 0)}`,
        intersects: "that touch each",
        within: "that each is inside",
        contains: "inside each",
      }[step.relation];
      const onlyCount = added.length === 0 && counted.length === 1 && counted[0] === "a count";
      return `with ${what} ${onlyCount ? "of" : "from"} ${other(step)} ${where}`;
    }
    case "dissolve": {
      const stats = (step.stats ?? []).map(statText);
      return (
        (step.by.length > 0 ? `merged by ${listText(step.by)}` : "merged into one") +
        (stats.length > 0 ? `, with ${listText(stats)}` : "")
      );
    }
  }
}

/** A step alone, as an item of a list: "Within 2 km of Flood zones". */
export function describeStep(step: RecipeStep, source: string, words: Words): string {
  const text = phrase(step, words, source);
  const alone =
    step.tool === "select" || step.tool === "filter"
      ? `Only those ${text}`
      : text.replace(/^with /, step.tool === "buffer" ? "" : "add ");
  return alone.charAt(0).toUpperCase() + alone.slice(1);
}

/** "Schools within 2 km of Flood zones, then cut to Jakarta". Without a full stop. */
export function describeRecipe(recipe: Recipe, words: Words): string {
  const source = words.nameOf(recipe.source);
  if (recipe.steps.length === 0) return `A copy of ${source}`;
  const parts = recipe.steps.map((step, index) => {
    const text = phrase(step, words, recipe.source);
    if (index === 0) return ` ${text}`;
    const picks = step.tool === "select" || step.tool === "filter";
    return `, then ${picks ? "only those " : ""}${text}`;
  });
  const sentence = source + parts.join("");
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

/** Longer than this, a title says less: the rules go first, then the last steps. */
const TITLE_LENGTH = 80;

/** A title for the new layer; the source's own name when even one step is too long to say. */
export function suggestTitle(recipe: Recipe, words: Words): string {
  const whole = describeRecipe(recipe, words);
  if (whole.length <= TITLE_LENGTH) return whole;
  for (let count = recipe.steps.length; count > 0; count--) {
    const shorter = describeRecipe(
      { ...recipe, steps: recipe.steps.slice(0, count) },
      { ...words, withRules: false },
    );
    if (shorter.length <= TITLE_LENGTH) return shorter;
  }
  return `${words.nameOf(recipe.source)} (made)`.slice(0, 200);
}
