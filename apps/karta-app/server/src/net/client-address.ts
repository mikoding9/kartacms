/**
 * The client's address, for rate limits (D-121): the connection's remote
 * address, or with KARTA_TRUST_PROXY=true the last entry of X-Forwarded-For,
 * which is the address the proxy in front saw. The earlier entries are the
 * client's to choose, so they are never read. An IPv6 address counts by its /64
 * (D-223).
 */
import type { Context } from "hono";
import { clientBlock } from "./addresses.js";

export type ClientAddress = (c: Context) => string;

/** Without a Node socket (tests calling `app.request`), every request shares this key. */
export const UNKNOWN_ADDRESS = "unknown";

interface NodeBindings {
  incoming?: { socket?: { remoteAddress?: string | undefined } | undefined } | undefined;
  server?: NodeBindings | undefined;
}

/** The client at the other end of the TCP connection, from @hono/node-server's bindings. */
export function connectionAddress(c: Context): string {
  const env = c.env as NodeBindings | undefined;
  const bindings = env?.server ?? env;
  return clientBlock(bindings?.incoming?.socket?.remoteAddress || UNKNOWN_ADDRESS);
}

export function clientAddress(trustProxy: boolean): ClientAddress {
  if (!trustProxy) return connectionAddress;
  return (c) => {
    const forwarded = c.req.header("x-forwarded-for");
    const last = forwarded?.split(",").at(-1)?.trim();
    return last ? clientBlock(last) : connectionAddress(c);
  };
}
