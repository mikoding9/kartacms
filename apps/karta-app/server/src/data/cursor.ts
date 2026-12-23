/**
 * Paging cursors (D-089): opaque base64url of JSON. A keyset cursor holds the
 * feature id to start after (or before, for `prev`); an offset cursor holds the
 * offset, for layers without a feature id; a sort cursor holds the last row's
 * value and feature id, and the sort they belong to (D-164). Values are bound
 * as parameters, so a tampered cursor only moves the start.
 */

export type Cursor = KeysetCursor | OffsetCursor | SortCursor;

export interface KeysetCursor {
  /** The feature id of the last row of the page before (next) or first row of the page after (prev). */
  k: string | number;
  d: "next" | "prev";
}

export interface OffsetCursor {
  o: number;
}

/** Forward only: the rows after this one. */
export interface SortCursor {
  /** The sort, as its parameter has it: `name` or `-name`. */
  s: string;
  /** The last row's value as PostgreSQL's text; null when the page ended among the nulls. */
  v: string | null;
  /** The last row's feature id. */
  k: string;
}

/** Longest key a cursor carries; longer text ids page by offset in practice never. */
export const MAX_KEY_LENGTH = 1000;
/** Characters are counted as PostgreSQL does, so one may be two UTF-16 units. */
const fits = (text: string) =>
  text.length <= 2 * MAX_KEY_LENGTH && [...text].length <= MAX_KEY_LENGTH;
/** Room for a value, a key and a sort of the longest kind, escaped as JSON, in base64. */
const MAX_CURSOR_LENGTH = 20_000;

export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

/** The cursor, or undefined for anything malformed (the routes answer 400). */
export function decodeCursor(text: string): Cursor | undefined {
  if (text.length === 0 || text.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(text)) {
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort().join(",");
  if (keys === "o") {
    const { o } = record;
    return typeof o === "number" && Number.isSafeInteger(o) && o >= 0 ? { o } : undefined;
  }
  if (keys === "d,k") {
    const { k, d } = record;
    if (d !== "next" && d !== "prev") return undefined;
    if (typeof k === "number" && Number.isSafeInteger(k)) return { k, d };
    if (typeof k === "string" && k.length <= MAX_KEY_LENGTH && !k.includes("\0")) return { k, d };
  }
  if (keys === "k,s,v") {
    const { k, s, v } = record;
    if (typeof k !== "string" || typeof s !== "string" || !(v === null || typeof v === "string")) {
      return undefined;
    }
    // PostgreSQL's text holds no NUL.
    if (!fits(k) || !fits(v ?? "") || `${k}${v ?? ""}`.includes("\0")) return undefined;
    return { s, v, k };
  }
  return undefined;
}
