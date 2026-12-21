/** Stand-ins for /pub tests: a glyphs dir on disk and objects in memory. */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GetResult, Storage } from "../storage/types.js";

/**
 * A temporary glyphs dir: each font gets the ranges 0-255 and 256-511, whose
 * bytes read `<font>/<range>`.
 */
export function glyphsDir(fonts: string[], ranges = ["0-255", "256-511"]): string {
  const dir = mkdtempSync(join(tmpdir(), "karta-glyphs-"));
  for (const font of fonts) {
    mkdirSync(join(dir, font));
    for (const range of ranges) writeFileSync(join(dir, font, `${range}.pbf`), `${font}/${range}`);
  }
  return dir;
}

/** Stored objects by key: their bytes as text. */
export type FakeObjects = Map<string, string>;

/** The storage module's `get`, over a map; records the keys asked for. */
export function objectStore(
  objects: FakeObjects,
): Pick<Storage, "get" | "presignGet"> & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    async presignGet(key, { expiresIn }) {
      return `https://storage.test/${key}?expires=${expiresIn}`;
    },
    async get(key): Promise<GetResult | null> {
      asked.push(key);
      const text = objects.get(key);
      if (text === undefined) return null;
      const bytes = new TextEncoder().encode(text);
      return {
        status: 200,
        etag: `etag-${key}`,
        contentLength: bytes.byteLength,
        contentRange: undefined,
        contentType: undefined,
        body: new Response(bytes).body as ReadableStream<Uint8Array>,
        bytes: async () => bytes,
      };
    },
  };
}
