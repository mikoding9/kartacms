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
  sum: "total",
  avg: "average",
  min: "lowest",
  max: "highest",
};

/** "total pupils and highest age": the numbers that aren't a count. */
const numbersText = (stats: readonly RecipeStat[]) =>
  listText(
    stats.flatMap(({ op, field }) => (op === "count" ? [] : [`${STAT_WORDS[op]} ${field ?? ""}`])),
  );

interface Words {
  nameOf: NameOf;
  /** The fields of the layers, for the times in a rule. */
  attributesOf?: ((layerId: string) => readonly RuleAttribute[]) | undefined;
  /** Left out of a title. */
  withRules?: boolean;
}

type Join = Extract<RecipeStep, { tool: "join" }>;

/** What a join adds: "the name of the Districts feature around each". */
function joined(step: Join, name: string): string {
  // "a layer you can't open" is no name to put before "feature".
  const hidden = name === HIDDEN_LAYER;
  const from = hidden ? `, from ${name}` : "";
  const named = hidden ? "" : `${name} `;
  const where = {
    near: `within ${distanceText(step.distance ?? 0)} of each`,
    intersects: "touching each",
    within: "around each",
    contains: "inside each",
  }[step.relation];
  const parts: string[] = [];
  if (step.take?.length) {
    const the = step.relation === "near" ? "the nearest" : "the";
    parts.push(
      `the ${listText(step.take.map((item) => item.field))} of ${the} ${named}feature ${where}${from}`,
    );
  }
  if (step.stats?.length) {
    const all = `${named}features ${where}${from}`;
    const numbers = numbersText(step.stats);
    const counts = step.stats.some((stat) => stat.op === "count");
    parts.push(
      counts
        ? `the number of ${all}${numbers && ` with their ${numbers}`}`
        : `the ${numbers} of the ${all}`,
    );
  }
  return parts.join(", and ") || `nothing from ${name}`;
}

/** A step as words after a noun: "within 2 km of Flood zones". */
function phrase(step: RecipeStep, words: Words, source: string): string {
  const { nameOf, attributesOf = () => [], withRules = true } = words;
  const ruleOf = (step: { layer: string; where?: Parameters<typeof ruleInWords>[0] }) =>
    step.where && withRules ? ruleInWords(step.where, attributesOf(step.layer)) : "";
  const other = (step: Parameters<typeof ruleOf>[0]) => {
    const rule = ruleOf(step);
    return nameOf(step.layer) + (rule && ` where ${rule}`);
  };
  switch (step.tool) {
    case "filter": {
      // Without a text: what a filter asks of a layer that can't be opened isn't told.
      const rule = ruleInWords(step.where, attributesOf(source));
      return rule ? `where ${rule}` : "that match a condition";
    }
    case "buffer":
      return `the area within ${distanceText(step.distance)} of each`;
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
      const rule = ruleOf(step);
      // After "each" it would seem to be about the source.
      return (
        `with ${joined(step, nameOf(step.layer))}` +
        (rule && ` (only ${nameOf(step.layer)} where ${rule})`)
      );
    }
    case "dissolve": {
      const stats = step.stats ?? [];
      const numbers = numbersText(stats);
      const added = [
        ...(stats.some((stat) => stat.op === "count") ? ["the number of features"] : []),
        ...(numbers ? [`the ${numbers}`] : []),
      ];
      return (
        (step.by.length > 0 ? `merged by ${listText(step.by)}` : "merged into one") +
        (added.length > 0 ? `, with ${added.join(" and ")}` : "")
      );
    }
  }
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const picks = (step: RecipeStep) => step.tool === "select" || step.tool === "filter";

/** The source with one step done to it. */
const withStep = (source: string, step: RecipeStep, text: string) =>
  step.tool === "buffer"
    ? `the area within ${distanceText(step.distance)} of ${source}`
    : `${source} ${text}`;

/** A step alone, as an item of a list: "Only those within 2 km of Flood zones". */
export function describeStep(step: RecipeStep, source: string, words: Words): string {
  const text = phrase(step, words, source);
  return capital(
    picks(step) ? `only those ${text}` : step.tool === "join" ? text.replace(/^with/, "add") : text,
  );
}

/** "Schools within 2 km of Flood zones, then cut to Jakarta". Without a full stop. */
export function describeRecipe(recipe: Recipe, words: Words): string {
  const source = words.nameOf(recipe.source);
  const [first, ...rest] = recipe.steps;
  if (!first) return `A copy of ${source}`;
  return capital(
    [
      withStep(source, first, phrase(first, words, recipe.source)),
      ...rest.map(
        (step) => `${picks(step) ? "only those " : ""}${phrase(step, words, recipe.source)}`,
      ),
    ].join(", then "),
  );
}

const TITLE_LENGTH = 60;

/** The step that says most about the result goes into the title. */
const TITLE_ORDER: readonly Tool[] = [
  "select",
  "clip",
  "erase",
  "buffer",
  "filter",
  "join",
  "dissolve",
];

/** The longest title that the server takes. */
const TITLE_LIMIT = 200;

/** At most so long, and never half a character at the end. */
export const cutTitle = (text: string, length = TITLE_LIMIT) =>
  text.length <= length
    ? text
    : text
        .slice(0, length)
        .replace(/[\uD800-\uDBFF]$/, "")
        .trimEnd();

/** A short title for the new layer: its source and the one step that says most. */
export function suggestTitle(recipe: Recipe, words: Words): string {
  const source = words.nameOf(recipe.source);
  const steps = TITLE_ORDER.flatMap((tool) => recipe.steps.filter((step) => step.tool === tool));
  if (steps.length === 0) return cutTitle(`A copy of ${source}`);
  for (const step of steps) {
    const plain: Words = { ...words, withRules: false };
    const titles = [
      withStep(source, step, phrase(step, words, recipe.source)),
      // The same, shorter.
      step.tool === "filter"
        ? `${source}, filtered`
        : step.tool === "dissolve"
          ? `${source}, merged`
          : step.tool === "join"
            ? `${source} with values from ${words.nameOf(step.layer)}`
            : withStep(source, step, phrase(step, plain, recipe.source)),
    ];
    const short = titles.find((title) => title.length <= TITLE_LENGTH);
    if (short) return capital(short);
  }
  return `${cutTitle(capital(source), TITLE_LIMIT - 7)} (made)`;
}
