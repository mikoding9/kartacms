/**
 * Who asks, for the queue in front of the public queries (D-223): kept beside
 * the request, so that the tile engine, the data service and the totals need
 * not hand it on.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { MiddlewareHandler } from "hono";
import type { ClientAddress } from "./client-address.js";

export interface Asker {
  address: string;
  /** Aborts when the client closes the connection. */
  signal: () => AbortSignal | undefined;
}

const asking = new AsyncLocalStorage<Asker>();

export const asker = (): Asker | undefined => asking.getStore();

/** Mounted before the routes. */
export function rememberAsker(clientAddress: ClientAddress): MiddlewareHandler {
  return (c, next) =>
    asking.run({ address: clientAddress(c), signal: () => c.req.raw.signal }, next);
}

/** For work whose answer others get too: it goes on when the first who asked has gone. */
export function forEveryone<T>(work: () => T): T {
  const who = asking.getStore();
  return who ? asking.run({ ...who, signal: () => undefined }, work) : work();
}
