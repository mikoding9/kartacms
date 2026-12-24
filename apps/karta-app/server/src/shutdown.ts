/** How this process stops (D-185): by itself, before a container is killed after 10 seconds. */
import type { Server } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { reason } from "./maintenance.js";

/** How long the requests under way may take to finish. */
const REQUESTS_MS = 5_000;
/** The whole of it, whatever doesn't answer. */
const LIMIT_MS = 9_000;
const IDLE_CHECK_MS = 200;

export interface ShutdownOptions {
  server: Pick<Server, "close" | "closeIdleConnections" | "closeAllConnections">;
  /** Begun at once, side by side. One that fails is logged. */
  stops: Record<string, () => Promise<unknown> | undefined>;
  /** When all of those and the last request are done: they still use the pool. */
  end: () => Promise<unknown>;
  exit: () => void;
  log: (message: string) => void;
  requestsMs?: number | undefined;
  limitMs?: number | undefined;
}

/** Takes no more requests, lets those under way finish, and exits within the limit. */
export async function shutDown(options: ShutdownOptions): Promise<void> {
  const { server, log } = options;
  const waiting = new Set<string>();
  /** Never fails, and says what is still going on at the limit. */
  const step = async (name: string, work: () => Promise<unknown> | undefined) => {
    waiting.add(name);
    try {
      await work();
    } catch (e) {
      log(`Shutting down: ${name}: ${reason(e)}`);
    }
    waiting.delete(name);
  };

  const requests = async () => {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    // A connection that is kept alive would stay open after its last answer.
    const idle = setInterval(() => server.closeIdleConnections(), IDLE_CHECK_MS);
    const cut = setTimeout(() => server.closeAllConnections(), options.requestsMs ?? REQUESTS_MS);
    await closed;
    clearInterval(idle);
    clearTimeout(cut);
  };

  const all = async () => {
    await Promise.all([
      step("requests", requests),
      ...Object.entries(options.stops).map(([name, stop]) => step(name, stop)),
    ]);
    await step("database", options.end);
  };
  await Promise.race([all(), sleep(options.limitMs ?? LIMIT_MS)]);
  if (waiting.size > 0) log(`Stopped without waiting any longer for: ${[...waiting].join(", ")}.`);
  options.exit();
}
