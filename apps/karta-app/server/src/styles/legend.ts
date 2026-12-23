/**
 * A style's own legend settings, `metadata["karta:legend"]` (D-161). The legend
 * itself is worked out in the browser (D-160); the server checks the settings'
 * shape when a style is saved and passes them on.
 */
import { z } from "zod";
import { named } from "../openapi/schemas.js";
import type { LayerStyleSpec } from "../registry/starting-styles.js";

export const LEGEND_KEY = "karta:legend";
export const MAX_LEGEND_LABELS = 200;

/** `value:<value>`, `other`, `class:<start>` (`class:` for the first), `nodata`, `layer:<id>`. */
const ROW_KEY = /^(other|nodata|value:[\s\S]*|class:(-?\d+(\.\d+)?(e[+-]?\d+)?)?|layer:[\s\S]+)$/;

const text = (what: string, max: number) => {
  const message = `the ${what} must be 1 to ${max} characters.`;
  return z.string(message).min(1, message).max(max, message);
};

export const LegendSettingsSchema = named(
  "LegendSettings",
  'A style\'s legend settings, from its `metadata["karta:legend"]` (D-161). They never change how the map is drawn.',
  z.strictObject(
    {
      hidden: z
        .literal(true, "only true is allowed; leave it out to show the legend.")
        .optional()
        .meta({ description: "The layer has no legend." }),
      title: text("title", 100).optional().meta({ description: "Replaces the legend's heading." }),
      labels: z
        .record(
          text("row key", 300).regex(
            ROW_KEY,
            "not a row key: use value:<value>, other, class:<start>, nodata or layer:<style layer id>.",
          ),
          text("label", 100),
          "must be an object of labels by row key.",
        )
        .refine((labels) => Object.keys(labels).length <= MAX_LEGEND_LABELS, {
          message: `at most ${MAX_LEGEND_LABELS} labels.`,
        })
        .optional()
        .meta({
          description: `Row labels, at most ${MAX_LEGEND_LABELS}, by row key: \`value:<value>\`, \`other\`, \`class:<start>\` (\`class:\` for the first), \`nodata\` or \`layer:<style layer id>\`. A key without a row is ignored.`,
        }),
    },
    { error: (issue) => (issue.code === "invalid_type" ? "must be an object." : undefined) },
  ),
);
export type LegendSettings = z.infer<typeof LegendSettingsSchema>;

/** A key as a problem names it: keys are user input of any length. */
const shown = (key: PropertyKey) => {
  const name = String(key);
  return name.length > 60 ? `${name.slice(0, 60)}…` : name;
};

/** What is wrong with a style's legend settings, as style problems. */
export function legendProblems(value: unknown): string[] {
  const parsed = LegendSettingsSchema.safeParse(value);
  if (parsed.success) return [];
  const at = (path: readonly PropertyKey[]) =>
    ["metadata", LEGEND_KEY, ...path.map(shown)].join(".");
  return parsed.error.issues.flatMap((issue) => {
    if (issue.code === "unrecognized_keys") {
      return issue.keys.map((key) => `${at([...issue.path, key])}: not allowed.`);
    }
    // A refused record key keeps its own message inside.
    const message =
      issue.code === "invalid_key" ? (issue.issues[0]?.message ?? issue.message) : issue.message;
    return [`${at(issue.path)}: ${message}`];
  });
}

/** The legend settings of the style that is drawn; null when it has none, or none readable. */
export function legendOf(spec: LayerStyleSpec): LegendSettings | null {
  return LegendSettingsSchema.safeParse(spec.metadata?.[LEGEND_KEY]).data ?? null;
}
