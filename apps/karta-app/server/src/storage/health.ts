/**
 * Whether the storage key may do what karta-app needs (D-221): asked at the start, until
 * it may, and now and then after that. For the log and the health routes.
 */
import type { CheckedStorage } from "./types.js";

export interface StorageHealth {
  /** `checking` until the first answer. */
  status: "checking" | "ok" | "refused" | "unreachable";
  /** What the key may not do, such as "write uploads/"; only while `refused`. */
  refused: string[];
}

export interface StorageWatch {
  current(): StorageHealth;
  stop(): void;
}

const FIRST_RETRY_MS = 10_000;
const LONGEST_RETRY_MS = 5 * 60_000;
const WHEN_OK_MS = 60 * 60_000;

export function watchStorage(
  storage: Pick<CheckedStorage, "refusals">,
  log: (message: string) => void,
): StorageWatch {
  let health: StorageHealth = { status: "checking", refused: [] };
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let retryMs = FIRST_RETRY_MS;

  async function look(): Promise<void> {
    let next: StorageHealth;
    let message: string;
    try {
      const refused = await storage.refusals();
      if (refused.length > 0) {
        next = { status: "refused", refused };
        message = `Storage refuses karta-app's key (KARTA_STORAGE_ACCESS_KEY). It may not: ${refused.join(", ")}. The key may be unknown to storage, have a wrong secret, or lack rights: see docs/operations.md, "Storage keys".`;
      } else {
        next = { status: "ok", refused: [] };
        message = "Storage: karta-app's key may do what it needs.";
      }
    } catch (error) {
      next = { status: "unreachable", refused: [] };
      message = `Storage can't be used: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (stopped) return;
    const changed = next.status !== health.status || next.refused.join() !== health.refused.join();
    health = next;
    if (changed) log(message);
    const ok = next.status === "ok";
    timer = setTimeout(() => void look(), ok ? WHEN_OK_MS : retryMs);
    timer.unref();
    retryMs = ok ? FIRST_RETRY_MS : Math.min(retryMs * 2, LONGEST_RETRY_MS);
  }
  void look();

  return {
    current: () => health,
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
