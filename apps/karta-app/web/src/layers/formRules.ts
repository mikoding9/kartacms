/**
 * A field's rules (D-180) in the feature form: what a new feature starts with, the
 * options of a list, the hint under a field and what a value breaks. What the rules
 * mean is in @karta/job-types/form-rules, which the server uses too.
 */
import { choiceOf, type FieldRules, ruleMessage, surelyBroken } from "@karta/job-types/form-rules";
import { attributeKind } from "@karta/job-types/row-rule";
import type { Layer, LayerAttribute } from "../api/types.ts";
import { fieldViews } from "../fields/layerFields.ts";
import type { SelectOption } from "../ui/index.tsx";
import { type Draft, fieldInput, toDraft, toFieldText } from "./items.ts";

/** Each field's rules that hold now, by attribute; the feature id is never edited. */
export function layerRules(layer: Layer, featureId: string | null): Map<string, FieldRules> {
  return new Map(
    fieldViews(layer).flatMap(({ name, rules }) =>
      rules && name !== featureId ? [[name, rules] as const] : [],
    ),
  );
}

/** The form's first values: the feature's, or the defaults for a new one. */
export function firstDraft(
  attributes: LayerAttribute[],
  properties: Record<string, unknown> | null,
  rules: ReadonlyMap<string, FieldRules>,
): Draft {
  const draft = toDraft(attributes, properties ?? {});
  for (const attribute of attributes) {
    const own = rules.get(attribute.name);
    if (!own) continue;
    const value = properties ? properties[attribute.name] : own.default;
    if (value === null || value === undefined) continue;
    // A listed number can be written another way (1.50): the list's own text selects it.
    const choice = choiceOf(attribute.type, own, value);
    draft[attribute.name] = {
      text: toFieldText(fieldInput(attribute), choice ? choice.value : value),
      empty: false,
    };
  }
  return draft;
}

/** The options of a field with choices. `was` is its value when the form opened. */
export function choiceOptions(rules: FieldRules, was: string): SelectOption[] {
  const choices = rules.choices ?? [];
  const labels = choices.map((choice) => choice.label ?? String(choice.value));
  return [
    { value: "", label: "Empty" },
    ...choices.map((choice, index) => {
      const label = labels[index] as string;
      const shared = labels.indexOf(label) !== labels.lastIndexOf(label);
      return {
        value: String(choice.value),
        label: shared ? `${label} (${choice.value})` : label,
      };
    }),
    // A value from before the rule can stay.
    ...(was !== "" && !choices.some((choice) => String(choice.value) === was)
      ? [{ value: was, label: `${was} (not in the list)` }]
      : []),
  ];
}

const shown = (value: string | number | undefined) => String(value).replace("T", " ");

/** The limits in words, for under the field; undefined without any. */
export function ruleHint(
  { type }: LayerAttribute,
  { min, max, maxLength }: FieldRules,
): string | undefined {
  const isNumber = attributeKind(type) === "number";
  if (maxLength !== undefined) {
    return `At most ${maxLength} ${maxLength === 1 ? "character" : "characters"}.`;
  }
  if (min !== undefined && max !== undefined) return `From ${shown(min)} to ${shown(max)}.`;
  if (min !== undefined) return `${shown(min)} or ${isNumber ? "more" : "later"}.`;
  if (max !== undefined) {
    return `${shown(max)} or ${isNumber ? "less" : "earlier"}.`;
  }
  return undefined;
}

/** What is wrong with a value, in words; undefined when it breaks no rule for certain. */
export function valueProblems(
  attribute: LayerAttribute,
  rules: FieldRules | undefined,
  value: unknown,
): string | undefined {
  if (!rules) return undefined;
  const broken = surelyBroken(attribute.type, rules, value);
  return broken.map((rule) => ruleMessage(attribute.type, rules, rule)).join(" ") || undefined;
}
