/**
 * The query of a paged admin list (D-143), in the catalogue's names (D-122):
 * `limit`, `offset`, `sort` (a field, `-field` for descending), `q`, and the
 * list's filters, each one value or several separated by commas. Empty
 * and blank parameters count as absent; anything else unknown is `400 invalid_query`.
 */
import type { Context } from "hono";
import { z } from "zod";
import { escapeLike } from "../catalogue/service.js";

export const MAX_LIST_LIMIT = 200;
export const DEFAULT_LIST_LIMIT = 50;
export const MAX_LIST_OFFSET = 100_000;

export const Limit = z.coerce
  .number()
  .int()
  .min(1)
  .max(MAX_LIST_LIMIT)
  .meta({
    description: `Rows per page, 1 to ${MAX_LIST_LIMIT}; ${DEFAULT_LIST_LIMIT} by default.`,
  });

export const Offset = z.coerce
  .number()
  .int()
  .min(0)
  .max(MAX_LIST_OFFSET)
  .meta({ description: "Rows to skip; 0 by default." });

/** Words to find, ignoring case; `%` and `_` are taken literally. */
export const Search = (what: string) =>
  z
    .string()
    .trim()
    .min(1)
    .max(200)
    .meta({ description: `Text to find in ${what}, ignoring case.` });

export interface Sort<F extends string> {
  field: F;
  descending: boolean;
}

/** `field` or `-field`, one of `fields`. */
export function sortParam<const F extends string>(fields: readonly F[], fallback: string) {
  const values = fields.flatMap((field) => [field, `-${field}`]) as [string, ...string[]];
  return z
    .enum(values)
    .transform(
      (value): Sort<F> =>
        value.startsWith("-")
          ? { field: value.slice(1) as F, descending: true }
          : { field: value as F, descending: false },
    )
    .meta({
      description: `The order: one of ${fields.map((f) => `\`${f}\``).join(", ")}, with \`-\` in front for descending; \`${fallback}\` by default. Ties go by id.`,
    });
}

/** One value of `values`, or several separated by commas. */
export function anyOf<const V extends string>(values: readonly V[], what: string) {
  return z
    .string()
    .transform((text) =>
      text
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.enum(values as unknown as [V, ...V[]])).min(1))
    .meta({
      description: `Only ${what}: one of ${values.map((v) => `\`${v}\``).join(", ")}, or several separated by commas.`,
    });
}

/** `total` in a paged answer. */
export const Total = z.number().int().meta({ description: "Rows that match, before paging." });

/** The `ILIKE` pattern for a substring search. */
export const containsPattern = (q: string) => `%${escapeLike(q)}%`;

/** A case-insensitive substring test, the same as `ILIKE` with `containsPattern`. */
export const contains = (text: string | null | undefined, q: string) =>
  (text ?? "").toLowerCase().includes(q.toLowerCase());

/**
 * Parses the request's query with `schema`, empty parameters counting as absent.
 * Answers the parsed data, or the `400 invalid_query` response to send.
 */
export function parseListQuery<S extends z.ZodType>(
  c: Context,
  schema: S,
): { data: z.output<S> } | { response: Response } {
  // Empty and blank parameters (`?q=`, `?q=%20`) count as absent.
  const query = Object.fromEntries(
    Object.entries(c.req.query()).filter(([, v]) => (v ?? "").trim() !== ""),
  );
  const parsed = schema.safeParse(query);
  if (!parsed.success) {
    return {
      response: c.json({ error: "invalid_query", message: z.prettifyError(parsed.error) }, 400),
    };
  }
  return { data: parsed.data };
}

/** The rows of one page of an in-memory list. */
export const pageOf = <T>(rows: readonly T[], offset = 0, limit?: number) =>
  rows.slice(offset, limit === undefined ? undefined : offset + limit);
