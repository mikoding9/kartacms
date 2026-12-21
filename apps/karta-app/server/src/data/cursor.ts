/**
 * Paging cursors (D-089): opaque base64url of JSON. A keyset cursor holds the
 * feature id to start after (or before, for `prev`); an offset cursor holds the
 * offset, for layers without a feature id. Values are bound as parameters, so
 * a tampered cursor only moves the start.
 */

export type Cursor = KeysetCursor | OffsetCursor;

export interface KeysetCursor {
  /** The feature id of the last row of the page before (next) or first row of the page after (prev). */
  k: string | number;
  d: "next" | "prev";
}

export interface OffsetCursor {
  o: number;
}

/** Longest key a cursor carries; longer text ids page by offset in practice never. */
const MAX_KEY_LENGTH = 1000;

export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

/** The cursor, or undefined for anything malformed (the routes answer 400). */
export function decodeCursor(text: string): Cursor | undefined {
  if (text.length === 0 || text.length > 4 * MAX_KEY_LENGTH || !/^[A-Za-z0-9_-]+$/.test(text)) {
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
    if (typeof k === "string" && k.length <= MAX_KEY_LENGTH) return { k, d };
  }
  return undefined;
}
