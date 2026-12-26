/**
 * When each API key was last used (D-198). The tile path only notes the key's id in
 * memory, so it makes no database round trip (D-044); the ids are written together
 * every half a minute, each key at most once in ten minutes per replica.
 */
import { inArray, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { reason } from "../reason.js";

const FLUSH_MS = 30_000;
const AGAIN_AFTER_MS = 10 * 60_000;

export interface KeyUsage {
  used(id: string): void;
  /** Writes what was noted; a failure is logged, and those keys are noted again. */
  flush(): Promise<void>;
  /** The last write, before the database closes. */
  stop(): Promise<void>;
}

export function createKeyUsage(
  db: Db,
  { log, now = Date.now }: { log: (message: string) => void; now?: () => number },
): KeyUsage {
  const noted = new Set<string>();
  const written = new Map<string, number>();
  const usage: KeyUsage = {
    used(id) {
      if (now() - (written.get(id) ?? Number.NEGATIVE_INFINITY) >= AGAIN_AFTER_MS) noted.add(id);
    },
    async flush() {
      const ids = [...noted];
      if (ids.length === 0) return;
      noted.clear();
      for (const id of ids) written.set(id, now());
      try {
        await db
          .update(schema.apiKeys)
          .set({ lastUsedAt: sql`now()` })
          .where(inArray(schema.apiKeys.id, ids));
      } catch (error) {
        for (const id of ids) {
          written.delete(id);
          noted.add(id);
        }
        log(`API keys: could not record their use: ${reason(error)}`);
      }
    },
    async stop() {
      clearInterval(timer);
      await usage.flush();
    },
  };
  const timer = setInterval(() => void usage.flush(), FLUSH_MS);
  timer.unref();
  return usage;
}
