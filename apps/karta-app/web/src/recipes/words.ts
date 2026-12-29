/**
 * A recipe in words (D-253): each step as a phrase, the whole as one sentence, and a
 * title from it. The words follow the order of the steps, since each works on the
 * result of the one before.
 */
import type { Recipe, RecipeRasterStat, RecipeStat, RecipeStep } from "@karta/job-types/recipe";
import type { RuleAttribute } from "@karta/job-types/row-rule";
import { ruleInWords } from "../permissions/ruleDraft.ts";

export type Tool = RecipeStep["tool"];

/**
 * The name that a step has on screen, and what it does. `term`: what GIS and an error
 * ("Step 3 (contours)") call it, where the name is another one.
 */
export const TOOLS: Record<Tool, { label: string; help: string; term?: string }> = {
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
  slope: {
    label: "Steepness",
    term: "slope",
    help: "Work out how steep the ground is, from a raster of heights.",
  },
  contours: {
    label: "Areas or lines by value",
    term: "contours",
    help: "Turn a raster into the areas between certain values, or the lines at them.",
  },
  zonal: {
    label: "Numbers from a raster",
    term: "zonal statistics",
    help: "Add the average, lowest or highest value of a raster inside each area.",
  },
  // In place of an installed tool that isn't there any more.
  custom: { label: "Tool", help: "A tool that was installed beside Karta." },
};

/** Karta's own, in the order they are offered. */
export const TOOL_ORDER: readonly Tool[] = [
  "slope",
  "contours",
  "select",
  "filter",
  "buffer",
  "clip",
  "erase",
  "join",
  "zonal",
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

const RASTER_WORDS: Record<RecipeRasterStat["op"], string> = {
  mean: "average",
  min: "lowest",
  max: "highest",
  sum: "total",
};
const MEASURE_WORDS = {
  value: "value",
  slope_degree: "steepness in degrees",
  slope_percent: "steepness in percent",
};

interface Words {
  nameOf: NameOf;
  /** What an installed tool is called; without it, its name in the recipe. */
  toolTitle?: ((name: string) => string | undefined) | undefined;
  /** The fields of the layers, for the times in a rule. */
  attributesOf?: ((layerId: string) => readonly RuleAttribute[]) | undefined;
  /** Left out of a title. */
  withRules?: boolean;
}

/** The fields that contours make, which nobody has named. */
export const LEVEL_TITLES: [string, string][] = [
  ["level", "The value of the line"],
  ["level_min", "Every value in the area is this or more"],
  ["level_max", "Every value in the area is below this"],
];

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

/** So many levels are named one by one. */
const SAID_LEVELS = 5;
const numberText = (value = 0) => value.toLocaleString("en", { maximumFractionDigits: 6 });

const toolName = ({ name }: { name: string }, { toolTitle }: Words) => toolTitle?.(name) ?? name;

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
    case "slope":
      return `the steepness in ${step.unit === "percent" ? "percent" : "degrees"}`;
    case "contours": {
      const levels = step.levels ?? [];
      const at =
        levels.length > SAID_LEVELS
          ? `at ${levels.length} values from ${numberText(levels[0])} to ${numberText(levels.at(-1))}`
          : step.interval === undefined
            ? `at ${listText(levels.map(numberText))}`
            : `every ${numberText(step.interval)}`;
      return step.as === "lines" ? `as lines ${at}` : `as areas split ${at}`;
    }
    case "zonal": {
      const stats = listText(step.stats.map(({ op }) => RASTER_WORDS[op]));
      return `with the ${stats} ${MEASURE_WORDS[step.measure]} of ${nameOf(step.layer)} in each`;
    }
    case "custom": {
      const layers = listText(Object.values(step.inputs).map(nameOf));
      return `through the tool “${toolName(step, words)}”${layers && ` with ${layers}`}`;
    }
  }
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const picks = (step: RecipeStep) => step.tool === "select" || step.tool === "filter";
const adds = (step: RecipeStep) => step.tool === "join" || step.tool === "zonal";

/** The source with one step done to it. */
const withStep = (source: string, step: RecipeStep, text: string) =>
  step.tool === "buffer"
    ? `the area within ${distanceText(step.distance)} of ${source}`
    : step.tool === "slope"
      ? `the steepness of ${source} in ${step.unit === "percent" ? "percent" : "degrees"}`
      : `${source} ${text}`;

/** A step alone, as an item of a list: "Only those within 2 km of Flood zones". */
export function describeStep(step: RecipeStep, source: string, words: Words): string {
  const text = phrase(step, words, source);
  return capital(
    picks(step) ? `only those ${text}` : adds(step) ? text.replace(/^with/, "add") : text,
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
  "custom",
  "contours",
  "select",
  "clip",
  "erase",
  "buffer",
  "filter",
  "join",
  "zonal",
  "dissolve",
  "slope",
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
  const named = words.nameOf(recipe.source);
  // Areas by steepness are no areas by height.
  const source = recipe.steps.some((step) => step.tool === "slope")
    ? `steepness of ${named}`
    : named;
  const steps = TITLE_ORDER.flatMap((tool) => recipe.steps.filter((step) => step.tool === tool));
  if (steps.length === 0) return cutTitle(`A copy of ${source}`);
  for (const step of steps) {
    if (step.tool === "custom") {
      const title = `${toolName(step, words)}: ${named}`;
      if (title.length <= TITLE_LENGTH) return capital(title);
      continue;
    }
    const plain: Words = { ...words, withRules: false };
    const titles = [
      withStep(source, step, phrase(step, words, recipe.source)),
      // The same, shorter.
      step.tool === "filter"
        ? `${source}, filtered`
        : step.tool === "dissolve"
          ? `${source}, merged`
          : adds(step) && "layer" in step
            ? `${source} with values from ${words.nameOf(step.layer)}`
            : withStep(source, step, phrase(step, plain, recipe.source)),
    ];
    const short = titles.find((title) => title.length <= TITLE_LENGTH);
    if (short) return capital(short);
  }
  return `${cutTitle(capital(source), TITLE_LIMIT - 7)} (made)`;
}
