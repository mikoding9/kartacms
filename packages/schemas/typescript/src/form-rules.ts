/**
 * Rules for editing a field (D-180), shared by karta-app's server and admin SPA:
 * whether a set of rules suits the field's type, and which rules a value breaks.
 * The server's answer is the one that counts, and it judges the values in SQL
 * (karta-app's src/data/form-rules.ts); the form uses `brokenRules` to say so
 * before a request.
 *
 * Numbers are compared as decimal text, never as doubles: a bigint or a numeric
 * may have more digits than a double keeps, and then its rules hold it as text.
 *
 * Licensed MIT, like the rest of this package.
 */
import { type AttributeKind, attributeKind } from "./row-rule.ts";

export interface FieldChoice {
  /** As stored. A number that a double can't hold is text. */
  value: string | number;
  /** Shown in place of the value. */
  label?: string | undefined;
}

/** One field's rules; an absent key is no rule. */
export interface FieldRules {
  required?: true | undefined;
  choices?: FieldChoice[] | undefined;
  /** Numbers, dates and timestamps (ISO 8601). */
  min?: string | number | undefined;
  max?: string | number | undefined;
  /** Text: the most characters. */
  maxLength?: number | undefined;
  /** For new features that don't say. */
  default?: string | number | boolean | undefined;
}

/** The rules a value can break. */
export type FieldRuleName = "required" | "choices" | "min" | "max" | "maxLength";

export const FIELD_RULE_LIMITS = {
  choices: 200,
  /** Characters of a choice's label, and of its value. */
  choiceLength: 200,
  /** Characters of a default text. */
  textLength: 1000,
  maxLength: 1_000_000,
} as const;

const APPLIES: Record<AttributeKind, readonly (keyof FieldRules)[]> = {
  text: ["required", "choices", "maxLength", "default"],
  number: ["required", "choices", "min", "max", "default"],
  boolean: ["required", "default"],
  date: ["required", "min", "max", "default"],
  timestamp: ["required", "min", "max", "default"],
  timestamptz: ["required", "min", "max", "default"],
  uuid: ["required", "default"],
  // Lists, JSON, times: their values have too many forms to check here.
  other: ["required"],
};

/** Whether fields of this kind can have the rule. */
export function ruleApplies(kind: AttributeKind, rule: keyof FieldRules): boolean {
  return APPLIES[kind].includes(rule);
}

// --- Values --------------------------------------------------------------------------

/** A decimal number: `digits` × 10^-`scale`. */
interface Decimal {
  digits: bigint;
  scale: number;
}

const DECIMAL = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d{1,3}))?$/;

function decimalOf(value: unknown): Decimal | undefined {
  const text = typeof value === "number" ? String(value) : value;
  if (typeof text !== "string" || text.length > 400) return undefined;
  const match = DECIMAL.exec(text.trim());
  if (!match) return undefined;
  const [, sign, whole = "", fraction = "", bare = "", exponent = "0"] = match;
  const decimals = fraction + bare;
  let digits = BigInt(whole + decimals);
  let scale = decimals.length - Number(exponent);
  // The shortest form, so that 1.50 has one decimal and 1e3 none.
  while (scale > 0 && digits % 10n === 0n) {
    digits /= 10n;
    scale -= 1;
  }
  if (scale < 0) {
    digits *= 10n ** BigInt(-scale);
    scale = 0;
  }
  return { digits: sign === "-" ? -digits : digits, scale };
}

const sign = (n: bigint) => (n < 0n ? -1 : n > 0n ? 1 : 0);

function compareDecimals(a: Decimal, b: Decimal): number {
  const scale = Math.max(a.scale, b.scale);
  const at = (d: Decimal) => d.digits * 10n ** BigInt(scale - d.scale);
  return sign(at(a) - at(b));
}

/** The number for this text when a double holds it exactly, else the text. */
export function exactNumber(text: string): number | string {
  const trimmed = text.trim();
  const wanted = decimalOf(trimmed);
  const number = Number(trimmed);
  const got = Number.isFinite(number) ? decimalOf(number) : undefined;
  if (!wanted || !got || compareDecimals(wanted, got) !== 0) return trimmed;
  return Number.isInteger(number) && !Number.isSafeInteger(number) ? trimmed : number;
}

const MOMENT =
  /^(\d{4})-(\d\d)-(\d\d)(?:[T ]([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.(\d{1,6}))?)?)?(Z|[+-](?:0\d|1[0-5])(?::?[0-5]\d)?)?$/i;

interface Moment {
  /** Microseconds since 1970, in UTC when there is a zone, else on the value's own clock. */
  micros: bigint;
  hasTime: boolean;
  hasZone: boolean;
}

function momentOf(value: unknown): Moment | undefined {
  const match = typeof value === "string" ? MOMENT.exec(value.trim()) : null;
  if (!match) return undefined;
  const [, year, month, day, hour, minute = "0", second = "0", fraction = "", zone] = match;
  const days = Date.UTC(Number(year), Number(month) - 1, Number(day));
  const date = new Date(days);
  // No 30 February; and Date.UTC takes the years 0 to 99 for the twentieth century.
  if (
    date.getUTCFullYear() !== Number(year) ||
    date.getUTCMonth() !== Number(month) - 1 ||
    date.getUTCDate() !== Number(day)
  ) {
    return undefined;
  }
  let seconds =
    BigInt(days) / 1000n + BigInt(Number(hour ?? 0) * 3600 + Number(minute) * 60 + Number(second));
  if (zone && zone.toUpperCase() !== "Z") {
    const digits = zone.slice(1).replace(":", "").padEnd(4, "0");
    const offset = BigInt(Number(digits.slice(0, 2)) * 3600 + Number(digits.slice(2)) * 60);
    seconds -= zone.startsWith("-") ? -offset : offset;
  }
  return {
    micros: seconds * 1_000_000n + BigInt(fraction.padEnd(6, "0")),
    hasTime: hour !== undefined,
    hasZone: zone !== undefined,
  };
}

/** -1, 0 or 1; undefined when one of them can't be read as this kind. */
function compareValues(kind: AttributeKind, a: unknown, b: unknown): number | undefined {
  if (kind === "number") {
    const [x, y] = [decimalOf(a), decimalOf(b)];
    return x && y ? compareDecimals(x, y) : undefined;
  }
  if (kind === "date" || kind === "timestamp" || kind === "timestamptz") {
    const [x, y] = [momentOf(a), momentOf(b)];
    // Without its zone, a moment is unknown.
    if (!x || !y || (kind === "timestamptz" && !(x.hasZone && y.hasZone))) return undefined;
    return sign(x.micros - y.micros);
  }
  return undefined;
}

/** Text without the spaces that a `character(n)` column pads it with. */
const unpadded = (type: string, value: unknown) =>
  /^(?:character|bpchar)\(/i.test(type.trim()) ? String(value).replace(/ +$/, "") : String(value);

/** Whether two values of a field are the same one: 1.5 and "1.50" are. */
export function sameValue(type: string, a: unknown, b: unknown): boolean {
  if (attributeKind(type) === "number") return compareValues("number", a, b) === 0;
  return unpadded(type, a) === unpadded(type, b);
}

/** The choice with this value, if any. */
export function choiceOf(type: string, rules: FieldRules, value: unknown): FieldChoice | undefined {
  // Read from JSON as a double, it may be another number than the one stored.
  if (typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value)) {
    return undefined;
  }
  return rules.choices?.find((choice) => sameValue(type, choice.value, value));
}

const INTEGERS: Record<string, bigint> = {
  smallint: 2n ** 15n,
  integer: 2n ** 31n,
  bigint: 2n ** 63n,
};
const FLOATS = new Set(["real", "double precision"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** What PostgreSQL's text and JSON can't hold. */
const UNSTORABLE = /[\0\p{Cs}]/u;
const lengthOf = (text: string) => [...text].length;

function numberProblem(type: string, value: unknown): string | undefined {
  const decimal = decimalOf(value);
  if (!decimal || (typeof value !== "number" && typeof value !== "string")) {
    return "must be a number";
  }
  if (FLOATS.has(type)) {
    const number = type === "real" ? Math.fround(Number(value)) : Number(value);
    return Number.isFinite(number) && (number !== 0 || decimal.digits === 0n)
      ? undefined
      : "is out of the field's range";
  }
  if (typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value)) {
    return "has more digits than a JSON number keeps: send it as text";
  }
  const limit = INTEGERS[type];
  if (limit !== undefined) {
    if (decimal.scale > 0) return "must be a whole number";
    const { digits } = decimal;
    return digits >= -limit && digits < limit ? undefined : "is out of the field's range";
  }
  const numeric = /^numeric\((\d+),(-?\d+)\)$/.exec(type.replaceAll(" ", ""));
  if (!numeric) return undefined;
  const [precision, scale] = [Number(numeric[1]), Number(numeric[2])];
  if (decimal.scale > Math.max(scale, 0)) {
    return scale > 0 ? `can have at most ${scale} decimals` : "must be a whole number";
  }
  const size = decimal.digits < 0n ? -decimal.digits : decimal.digits;
  return size < 10n ** BigInt(Math.max(precision - scale, 0) + decimal.scale)
    ? undefined
    : "is out of the field's range";
}

/** Why a value can't be one of a field of this PostgreSQL type; undefined when it can. */
function valueProblem(pgType: string, value: unknown): string | undefined {
  const type = pgType.trim().toLowerCase();
  const kind = attributeKind(type);
  switch (kind) {
    case "number":
      return numberProblem(type, value);
    case "text": {
      if (typeof value !== "string" || UNSTORABLE.test(value)) return "must be text";
      if (value === "") return "can't be empty";
      const size = /^character(?: varying)?\((\d+)\)$/.exec(type)?.[1];
      return size !== undefined && lengthOf(value) > Number(size)
        ? `is longer than the field's ${size} characters`
        : undefined;
    }
    case "boolean":
      return typeof value === "boolean" ? undefined : "must be true or false";
    case "uuid":
      return typeof value === "string" && UUID.test(value) ? undefined : "must be a UUID";
    case "date": {
      const moment = momentOf(value);
      return moment && !moment.hasTime && !moment.hasZone
        ? undefined
        : "must be a date, such as 2026-01-31";
    }
    case "timestamp": {
      const moment = momentOf(value);
      return moment?.hasTime && !moment.hasZone
        ? undefined
        : "must be a date and time without a time zone, such as 2026-01-31T09:30:00";
    }
    case "timestamptz": {
      const moment = momentOf(value);
      return moment?.hasTime && moment.hasZone
        ? undefined
        : "must be a date and time with its time zone, such as 2026-01-31T09:30:00+01:00";
    }
    case "other":
      return "can't be set for this type";
  }
}

// --- The rules themselves -------------------------------------------------------------

const RULE_WORDS: Record<keyof FieldRules, string> = {
  required: "be required",
  choices: "have a list of choices: only text and numbers can",
  min: "have a minimum: only numbers and dates can",
  max: "have a maximum: only numbers and dates can",
  maxLength: "have a longest text: only text can",
  default: "have a default value",
};

/** What is wrong with one rule by itself; undefined when it suits the type. */
function ruleProblem(type: string, rules: FieldRules, rule: keyof FieldRules): string | undefined {
  if (!ruleApplies(attributeKind(type), rule)) return `can't ${RULE_WORDS[rule]}.`;
  const of = (what: string, value: unknown) => {
    const problem = valueProblem(type, value);
    return problem && `${what} ${problem}.`;
  };
  switch (rule) {
    case "required":
      return undefined;
    case "min":
      return of("the minimum", rules.min);
    case "max":
      return of("the maximum", rules.max);
    case "maxLength":
      return Number.isInteger(rules.maxLength) &&
        (rules.maxLength as number) >= 1 &&
        (rules.maxLength as number) <= FIELD_RULE_LIMITS.maxLength
        ? undefined
        : `the longest text must be a whole number from 1 to ${FIELD_RULE_LIMITS.maxLength}.`;
    case "default":
      return typeof rules.default === "string" &&
        lengthOf(rules.default) > FIELD_RULE_LIMITS.textLength
        ? `the default can have at most ${FIELD_RULE_LIMITS.textLength} characters.`
        : of("the default", rules.default);
    case "choices": {
      const choices = rules.choices ?? [];
      if (choices.length === 0) return "the list of choices is empty.";
      if (choices.length > FIELD_RULE_LIMITS.choices) {
        return `there can be at most ${FIELD_RULE_LIMITS.choices} choices.`;
      }
      const seen = new Set<string>();
      for (const { value, label } of choices) {
        const problem = of(`the choice “${value}”`, value);
        if (problem) return problem;
        if (lengthOf(String(value)) > FIELD_RULE_LIMITS.choiceLength) {
          return `a choice can have at most ${FIELD_RULE_LIMITS.choiceLength} characters.`;
        }
        if (
          label !== undefined &&
          (label === "" ||
            lengthOf(label) > FIELD_RULE_LIMITS.choiceLength ||
            UNSTORABLE.test(label))
        ) {
          return `the label of the choice “${value}” must be 1 to ${FIELD_RULE_LIMITS.choiceLength} characters.`;
        }
        const number = attributeKind(type) === "number" ? decimalOf(value) : undefined;
        const key = number ? `${number.digits}/${number.scale}` : String(value);
        if (seen.has(key)) return `the choice “${value}” is listed twice.`;
        seen.add(key);
      }
      return undefined;
    }
  }
}

const isSet = (rules: FieldRules, rule: keyof FieldRules) => rules[rule] !== undefined;
const ALL: readonly (keyof FieldRules)[] = [
  "required",
  "choices",
  "min",
  "max",
  "maxLength",
  "default",
];

/** Why a field of this PostgreSQL type can't have these rules; undefined when it can. */
export function rulesProblem(type: string, rules: FieldRules): string | undefined {
  for (const rule of ALL) {
    const problem = isSet(rules, rule) ? ruleProblem(type, rules, rule) : undefined;
    if (problem) return problem;
  }
  if (
    rules.min !== undefined &&
    rules.max !== undefined &&
    compareValues(attributeKind(type), rules.min, rules.max) === 1
  ) {
    return "the minimum is above the maximum.";
  }
  if (rules.default !== undefined) {
    const [broken] = brokenRules(type, rules, rules.default);
    if (broken) return `the default breaks a rule: ${lowerFirst(ruleMessage(type, rules, broken))}`;
  }
  return undefined;
}

/**
 * The rules that suit the field's type now; undefined when none does. A field can
 * get another type when its file is replaced: a rule that no longer fits is
 * ignored, and holds again if the type comes back (as formats do, D-158).
 */
export function fittingRules(type: string, rules: FieldRules | undefined): FieldRules | undefined {
  if (!rules) return undefined;
  const fits = ALL.filter((rule) => isSet(rules, rule) && !ruleProblem(type, rules, rule));
  if (fits.length === 0) return undefined;
  const kept = Object.fromEntries(fits.map((rule) => [rule, rules[rule]])) as FieldRules;
  if (kept.default !== undefined && brokenRules(type, kept, kept.default).length > 0) {
    delete kept.default;
  }
  return Object.keys(kept).length > 0 ? kept : undefined;
}

/** The choices that have a label, as whoever only reads the layer gets the rules. */
export function labelledChoices(rules: FieldRules | undefined): FieldRules | undefined {
  const choices = rules?.choices?.filter((choice) => choice.label !== undefined) ?? [];
  return choices.length > 0 ? { choices } : undefined;
}

/**
 * The rules this value breaks. Empty text is no value. Only `required` asks for
 * one, so a missing value breaks nothing else. A value that can't be read as the
 * field's type breaks nothing here: PostgreSQL refuses it.
 */
export function brokenRules(type: string, rules: FieldRules, value: unknown): FieldRuleName[] {
  const kind = attributeKind(type);
  if (value === null || value === undefined || (kind === "text" && unpadded(type, value) === "")) {
    return rules.required ? ["required"] : [];
  }
  const broken: FieldRuleName[] = [];
  const listed = rules.choices?.some((choice) => sameValue(type, choice.value, value));
  if (listed === false) broken.push("choices");
  if (rules.min !== undefined && compareValues(kind, value, rules.min) === -1) broken.push("min");
  if (rules.max !== undefined && compareValues(kind, value, rules.max) === 1) broken.push("max");
  if (rules.maxLength !== undefined && lengthOf(unpadded(type, value)) > rules.maxLength) {
    broken.push("maxLength");
  }
  return broken;
}

/** A number as a column of this type keeps it: rounded, where the type rounds. */
function rounded(pgType: string, value: string | number): string | number {
  const type = pgType.trim().toLowerCase();
  if (type === "real") return Math.fround(Number(value));
  if (type === "double precision") return Number(value);
  const scale = /^numeric\(\d+,(-?\d+)\)$/.exec(type.replaceAll(" ", ""))?.[1];
  const decimal = decimalOf(value);
  if (scale === undefined || !decimal || decimal.scale <= Number(scale)) return value;
  const unit = 10n ** BigInt(decimal.scale - Number(scale));
  const size = decimal.digits < 0n ? -decimal.digits : decimal.digits;
  // Halves go away from zero, as PostgreSQL's do.
  const units = (2n * size + unit) / (2n * unit);
  return `${decimal.digits < 0n ? "-" : ""}${units}e${-Number(scale)}`;
}

/**
 * The rules a value breaks for certain, for a form: a number that keeps to its limits
 * once the column has rounded it is left to the server, which judges what is stored.
 */
export function surelyBroken(type: string, rules: FieldRules, value: unknown): FieldRuleName[] {
  const broken = brokenRules(type, rules, value);
  if (broken.length === 0 || attributeKind(type) !== "number") return broken;
  if (typeof value !== "number" && typeof value !== "string") return broken;
  const { min, max, choices } = rules;
  const stored = brokenRules(
    type,
    {
      ...rules,
      min: min === undefined ? min : rounded(type, min),
      max: max === undefined ? max : rounded(type, max),
      choices: choices?.map((choice) => ({ value: rounded(type, choice.value) })),
    },
    rounded(type, value),
  );
  return broken.filter((rule) => stored.includes(rule));
}

const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

/** A date or time as people read it in a message: without the T. */
const shown = (kind: AttributeKind, value: unknown) =>
  kind === "timestamp" || kind === "timestamptz" ? String(value).replace("T", " ") : String(value);

/** What to do about a broken rule, to stand at its field. */
export function ruleMessage(type: string, rules: FieldRules, rule: FieldRuleName): string {
  const kind = attributeKind(type);
  switch (rule) {
    case "required":
      return "Enter a value.";
    case "choices":
      return "Choose a value from the list.";
    case "min":
      return kind === "number"
        ? `Must be ${rules.min} or more.`
        : `Must be ${shown(kind, rules.min)} or later.`;
    case "max":
      return kind === "number"
        ? `Must be ${rules.max} or less.`
        : `Must be ${shown(kind, rules.max)} or earlier.`;
    case "maxLength":
      return `Must be at most ${rules.maxLength} ${rules.maxLength === 1 ? "character" : "characters"}.`;
  }
}
