/**
 * A guarded POST, for webhooks (D-177): the checks of safe-fetch.ts, on the
 * address the socket connects to, with the operator's allowlist (D-094). It
 * follows no redirect, keeps nothing of the answer but its status, and opens a
 * socket for each request. Every failure is an OutboundError without the URL.
 */
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { type AllowPrivate, isAllowedAddress } from "./addresses.js";
import {
  blocked,
  defaultResolver,
  guardedLookup,
  type HostResolver,
  hostOf,
  parseUrl,
  toOutboundError,
} from "./safe-fetch.js";
import { OutboundError } from "./types.js";

export interface SafePostOptions {
  /** From the start to the answer's status line and headers. */
  timeoutMs: number;
  allowPrivate: AllowPrivate;
}

export interface SafePoster {
  /** The answer's status, whatever it is: a redirect is an answer like any other. */
  post(
    url: string,
    init: { headers: Record<string, string>; body: string; signal?: AbortSignal | undefined },
  ): Promise<{ status: number }>;
  /**
   * Whether the guard would refuse the address as it stands: throws bad_url or
   * blocked_address. A name that doesn't resolve now passes. For the form only:
   * every request is checked again.
   */
  check(url: string): Promise<void>;
}

/** How much of an answer is read, and for how long, before the socket is closed. */
const DRAIN_BYTES = 16 * 1024;
const DRAIN_MS = 1_000;
const CHECK_MS = 5_000;

/** Lets the receiver finish a short answer; the outcome is known already. */
function drain(res: http.IncomingMessage): void {
  let read = 0;
  const timer = setTimeout(() => res.destroy(), DRAIN_MS);
  timer.unref();
  res.on("error", () => {});
  res.on("close", () => clearTimeout(timer));
  res.on("data", (chunk: Buffer) => {
    read += chunk.length;
    if (read > DRAIN_BYTES) res.destroy();
  });
}

export function createSafePoster(
  options: SafePostOptions,
  /** For tests: replaces DNS. */
  internals: { lookup?: HostResolver | undefined } = {},
): SafePoster {
  const resolveHost = internals.lookup ?? defaultResolver(options.allowPrivate);
  const allowed = (address: string, hostname: string) =>
    isAllowedAddress(address, false) || options.allowPrivate.allows(hostname, address);
  const lookup = guardedLookup(resolveHost, allowed);

  function parseAllowed(input: string): URL {
    const url = parseUrl(input);
    const host = hostOf(url);
    // A literal address never reaches the lookup hook.
    if (isIP(host) !== 0 && !allowed(host, host)) throw blocked();
    return url;
  }

  return {
    async post(input, { headers, body, signal }) {
      const timeout = AbortSignal.timeout(options.timeoutMs);
      const stop = signal ? AbortSignal.any([timeout, signal]) : timeout;
      try {
        const url = parseAllowed(input);
        const bytes = Buffer.from(body, "utf8");
        return await new Promise((resolve, reject) => {
          if (stop.aborted) throw new OutboundError("timeout", "The request timed out.");
          const req = (url.protocol === "https:" ? https : http).request(
            url,
            {
              method: "POST",
              agent: false,
              lookup,
              headers: {
                ...headers,
                "user-agent": "kartaCMS",
                accept: "*/*",
                "content-length": bytes.length,
              },
            },
            (res) => {
              drain(res);
              resolve({ status: res.statusCode ?? 0 });
            },
          );
          const onStop = () => req.destroy(new OutboundError("timeout", "The request timed out."));
          stop.addEventListener("abort", onStop, { once: true });
          req.on("close", () => stop.removeEventListener("abort", onStop));
          req.on("error", reject);
          req.end(bytes);
        });
      } catch (e) {
        throw toOutboundError(e, stop.aborted);
      }
    },

    async check(input) {
      const host = hostOf(parseAllowed(input));
      if (isIP(host) !== 0) return;
      let timer: NodeJS.Timeout | undefined;
      const addresses = await Promise.race([
        resolveHost(host).catch(() => []),
        new Promise<[]>((resolve) => {
          timer = setTimeout(() => resolve([]), CHECK_MS);
        }),
      ]);
      clearTimeout(timer);
      if (!addresses.every((a) => allowed(a.address, host))) throw blocked();
    },
  };
}
