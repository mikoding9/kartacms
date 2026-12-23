import type { Db } from "./client.js";
import { pgError } from "./errors.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const DEADLOCK_DETECTED = "40P01";
const RETRIES = 2;
const MAX_WAIT_MS = 100;

/**
 * Runs the work in a transaction, and again when PostgreSQL ends it to break a
 * deadlock: the other side then goes on, and this one finds the locks free.
 *
 * A change to a layer locks the layer, then the person, then their teams; a
 * change to a map locks the person, their teams, the map, then its layers. A
 * change to a team between them can close a circle, which no order that suits
 * all three avoids (D-169, D-170).
 *
 * The work may run up to three times, so it must do nothing that a rollback
 * doesn't undo: no storage or Hatchet calls, and nothing kept outside but what
 * it returns. NOTIFY is sent at commit, so once.
 */
export async function transact<T>(db: Db, work: (tx: Tx) => Promise<T>): Promise<T> {
  for (let retry = 0; ; retry++) {
    try {
      return await db.transaction(work);
    } catch (e) {
      if (retry >= RETRIES || pgError(e)?.code !== DEADLOCK_DETECTED) throw e;
      await new Promise((resolve) => setTimeout(resolve, Math.random() * MAX_WAIT_MS));
    }
  }
}
