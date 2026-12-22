/**
 * Keywords of layers and maps (D-122): free text, for search and the
 * catalogue's filters. Trimmed, empty ones dropped, duplicates dropped without
 * regard to case (the first spelling wins), then at most 20 of at most 50
 * characters each.
 */
import { z } from "zod";

export const MAX_KEYWORDS = 20;
export const MAX_KEYWORD_LENGTH = 50;

/** Trims, drops empty items and drops duplicates without regard to case. */
export function normalizeKeywords(raw: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const keyword = item.trim();
    const key = keyword.toLowerCase();
    if (!keyword || seen.has(key)) continue;
    seen.add(key);
    out.push(keyword);
  }
  return out;
}

/** A keyword list in a request body; checked after normalizing. */
export const Keywords = z
  .array(z.string().max(1000))
  .max(1000)
  .transform(normalizeKeywords)
  .superRefine((list, ctx) => {
    if (list.length > MAX_KEYWORDS) {
      ctx.addIssue({
        code: "custom",
        message: `At most ${MAX_KEYWORDS} keywords, not ${list.length}.`,
      });
    }
    const long = list.find((k) => k.length > MAX_KEYWORD_LENGTH);
    if (long !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: `A keyword has at most ${MAX_KEYWORD_LENGTH} characters: “${long.slice(0, 60)}…” is longer.`,
      });
    }
  })
  .meta({
    description: `Keywords for search and the catalogue (D-122). Each is trimmed; empty ones and duplicates (ignoring case) are dropped; then at most ${MAX_KEYWORDS}, each at most ${MAX_KEYWORD_LENGTH} characters. Replaces the whole list.`,
  });
