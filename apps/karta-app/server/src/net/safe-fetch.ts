/**
 * The outbound HTTP guard (AGENTS.md rule 13). Every request kartaCMS makes to
 * a URL an admin typed goes through a SafeFetcher, which:
 *
 * - accepts only http: and https: URLs without credentials;
 * - refuses internal, private, link-local and otherwise special addresses
 *   (unless `allowPrivate`), checked on the address the socket actually
 *   connects to: host names are resolved inside the socket's `lookup` hook and
 *   every resolved address is checked there, so DNS rebinding between a check
 *   and the connect is not possible; literal IPs are checked before connecting;
 * - follows redirects by hand, re-checking every hop, and refuses
 *   https → http downgrades;
 * - bounds the whole operation (all hops and the body) by one timeout;
 * - bounds the body, after decompression, by `maxBytes`.
 *
 * Any port is allowed: basemap and tile servers often run on 8080 and the
 * like, and the address checks are what protect internal services.
 *
 * Every failure is an OutboundError; no raw error escapes.
 */

import { promises as dnsPromises, type LookupAddress, type LookupOptions } from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import {
  OutboundError,
  type SafeFetcher,
  type SafeFetchOptions,
  type SafeResponse,
} from "./types.js";

/** Resolves a host name to all its addresses. */
export type HostResolver = (hostname: string) => Promise<LookupAddress[]>;

/**
 * Test seam, deliberately not part of the public contract in ./types.ts.
 * Production code calls createSafeFetcher(options) without it.
 */
export interface SafeFetchInternals {
  /** Replaces DNS resolution (default: dns.promises.lookup with all: true). */
  lookup?: HostResolver | undefined;
  /** Addresses for which this returns true are allowed even if private. */
  allowAddress?: ((address: string) => boolean) | undefined;
}

const USER_AGENT = "kartaCMS";
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

// ---------------------------------------------------------------------------
// Address policy

/**
 * Cloud metadata endpoints: refused even with allowPrivate, because reaching
 * them from the server hands out the instance's credentials. (AWS, GCP, Azure
 * and most others use 169.254.169.254; AWS also fd00:ec2::254 over IPv6.)
 */
const ALWAYS_BLOCKED = new BlockList();
ALWAYS_BLOCKED.addAddress("169.254.169.254", "ipv4");
ALWAYS_BLOCKED.addAddress("fd00:ec2::254", "ipv6");

const PRIVATE_V4 = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, includes 255.255.255.255 (broadcast)
] as const) {
  PRIVATE_V4.addSubnet(net, prefix, "ipv4");
}
PRIVATE_V4.addAddress("255.255.255.255", "ipv4");

const PRIVATE_V6 = new BlockList();
for (const [net, prefix] of [
  ["::", 128], // unspecified
  ["::1", 128], // loopback
  ["::", 96], // IPv4-compatible (deprecated); embedded v4 is checked first
  ["::ffff:0:0", 96], // IPv4-mapped; embedded v4 is checked first
  ["64:ff9b::", 96], // NAT64 well-known; embedded v4 is checked first
  ["64:ff9b:1::", 48], // NAT64 local use
  ["100::", 64], // discard-only
  ["2001::", 32], // Teredo (embeds an obfuscated IPv4)
  ["2001:db8::", 32], // documentation
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["ff00::", 8], // multicast
] as const) {
  PRIVATE_V6.addSubnet(net, prefix, "ipv6");
}

/** Parses an IPv6 address into its eight 16-bit groups. */
function ipv6Groups(address: string): number[] | undefined {
  let text = address;
  // A dotted IPv4 tail (::ffff:1.2.3.4) becomes two hex groups.
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  if (tail.includes(".")) {
    if (isIP(tail) !== 4) return undefined;
    const [a = 0, b = 0, c = 0, d = 0] = tail.split(".").map(Number);
    text = `${text.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const parse = (part: string | undefined): number[] =>
    part ? part.split(":").map((g) => Number.parseInt(g, 16)) : [];
  const head = parse(halves[0]);
  const rest = parse(halves[1]);
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  const groups = [...head, ...new Array<number>(Math.max(fill, 0)).fill(0), ...rest];
  if (groups.length !== 8 || groups.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff)) {
    return undefined;
  }
  return groups;
}

function v4FromGroups(hi: number, lo: number): string {
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

/**
 * The IPv4 address an IPv6 address stands for, when it embeds one in a way
 * that routes to that IPv4 host: IPv4-mapped (::ffff:a.b.c.d), IPv4-compatible
 * (::a.b.c.d), NAT64 well-known prefix (64:ff9b::a.b.c.d) and 6to4
 * (2002:aabb:ccdd::).
 */
function embeddedIPv4(address: string): string | undefined {
  const g = ipv6Groups(address);
  if (!g) return undefined;
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;
  const zeroMiddle = g2 === 0 && g3 === 0 && g4 === 0;
  if (g0 === 0 && g1 === 0 && zeroMiddle && (g5 === 0xffff || g5 === 0)) {
    return v4FromGroups(g6, g7);
  }
  if (g0 === 0x64 && g1 === 0xff9b && zeroMiddle && g5 === 0) return v4FromGroups(g6, g7);
  if (g0 === 0x2002) return v4FromGroups(g1, g2);
  return undefined;
}

/** Whether a connection to this IP address is allowed. Not for host names. */
export function isAllowedAddress(address: string, allowPrivate: boolean): boolean {
  const ip = (address.split("%")[0] ?? "").toLowerCase(); // drop an IPv6 zone id
  const family = isIP(ip);
  if (family === 4) {
    if (ALWAYS_BLOCKED.check(ip, "ipv4")) return false;
    return allowPrivate || !PRIVATE_V4.check(ip, "ipv4");
  }
  if (family === 6) {
    const v4 = embeddedIPv4(ip);
    if (v4 !== undefined) return isAllowedAddress(v4, allowPrivate);
    if (ALWAYS_BLOCKED.check(ip, "ipv6")) return false;
    return allowPrivate || !PRIVATE_V6.check(ip, "ipv6");
  }
  return false;
}

// ---------------------------------------------------------------------------
// URL checks

function hostOf(url: URL): string {
  const h = url.hostname;
  return h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h;
}

/** Parses and checks a URL's syntax (not its address). */
function parseUrl(input: string, base?: URL): URL {
  let url: URL;
  try {
    url = base ? new URL(input, base) : new URL(input);
  } catch {
    throw new OutboundError("bad_url", "The URL cannot be parsed.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new OutboundError("bad_url", "Only http and https URLs are allowed.");
  }
  if (url.username !== "" || url.password !== "") {
    throw new OutboundError("bad_url", "URLs with a user name or password are not allowed.");
  }
  if (hostOf(url) === "") throw new OutboundError("bad_url", "The URL has no host.");
  return url;
}

/**
 * The target of a redirect, resolved against the current URL. Refuses what
 * parseUrl refuses and a downgrade from https to http.
 */
export function resolveRedirect(current: URL, location: string): URL {
  const next = parseUrl(location, current);
  if (current.protocol === "https:" && next.protocol === "http:") {
    throw new OutboundError("bad_url", "A redirect from https to http is not allowed.");
  }
  return next;
}

// ---------------------------------------------------------------------------
// The fetcher

export function createSafeFetcher(
  options: SafeFetchOptions,
  internals: SafeFetchInternals = {},
): SafeFetcher {
  const resolveHost: HostResolver =
    internals.lookup ?? ((hostname) => dnsPromises.lookup(hostname, { all: true }));
  const allowed = (address: string): boolean =>
    internals.allowAddress?.(address) === true
      ? !ALWAYS_BLOCKED.check(address.toLowerCase(), isIP(address) === 6 ? "ipv6" : "ipv4")
      : isAllowedAddress(address, options.allowPrivate);

  const blocked = () =>
    new OutboundError("blocked_address", "The host resolves to an address that is not allowed.");

  /** Refuses a literal-IP host before any connection is attempted. */
  function checkLiteralHost(url: URL): void {
    const host = hostOf(url);
    if (isIP(host) !== 0 && !allowed(host)) throw blocked();
  }

  function sendRequest(url: URL, signal: AbortSignal): Promise<http.IncomingMessage> {
    return new Promise((resolve, reject) => {
      let lookupError: OutboundError | undefined;

      const lookup: LookupFunction = (hostname, lookupOptions: LookupOptions, callback) => {
        resolveHost(hostname).then(
          (all) => {
            const family = lookupOptions.family;
            const wanted =
              family === 4 || family === 6 ? all.filter((a) => a.family === family) : all;
            const first = wanted[0];
            if (!first) {
              lookupError = new OutboundError("network", "The host name could not be resolved.");
              callback(lookupError, "", 0);
              return;
            }
            // Every address must be allowed, not just the first: the socket may
            // try them all (happy eyeballs).
            if (!wanted.every((a) => allowed(a.address))) {
              lookupError = blocked();
              callback(lookupError, "", 0);
              return;
            }
            if (lookupOptions.all) callback(null, wanted);
            else callback(null, first.address, first.family);
          },
          () => {
            lookupError = new OutboundError("network", "The host name could not be resolved.");
            callback(lookupError, "", 0);
          },
        );
      };

      const transport = url.protocol === "https:" ? https : http;
      let req: http.ClientRequest;
      try {
        req = transport.request(
          url,
          {
            method: "GET",
            agent: false, // a fresh socket per request: every hop runs `lookup`
            lookup,
            signal,
            headers: {
              "User-Agent": USER_AGENT,
              Accept: options.accept ?? "*/*",
              "Accept-Encoding": "gzip, deflate, br",
            },
          },
          resolve,
        );
      } catch {
        reject(new OutboundError("bad_url", "The URL cannot be requested."));
        return;
      }
      req.on("error", (err) => reject(lookupError ?? err));
      req.end();
    });
  }

  async function readBody(res: http.IncomingMessage, signal: AbortSignal): Promise<Uint8Array> {
    const chunks: Buffer[] = [];
    let total = 0;
    const sink = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        total += chunk.length;
        if (total > options.maxBytes) {
          callback(tooLarge());
          return;
        }
        chunks.push(chunk);
        callback();
      },
    });

    const encoding = (res.headers["content-encoding"] ?? "identity").trim().toLowerCase();
    let decoder: zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | undefined;
    if (encoding === "gzip" || encoding === "x-gzip") decoder = zlib.createGunzip();
    else if (encoding === "deflate") decoder = zlib.createInflate();
    else if (encoding === "br") decoder = zlib.createBrotliDecompress();
    else if (encoding !== "identity" && encoding !== "") {
      res.destroy();
      throw new OutboundError("bad_body", `Unsupported content encoding "${encoding}".`);
    }

    try {
      if (decoder) await pipeline(res, decoder, sink, { signal });
      else await pipeline(res, sink, { signal });
    } catch (err) {
      if (
        decoder &&
        !signal.aborted &&
        !(err instanceof OutboundError) &&
        decoder.errored === err
      ) {
        throw new OutboundError("bad_body", "The response body could not be decompressed.");
      }
      throw err;
    }
    return new Uint8Array(Buffer.concat(chunks, total));
  }

  const tooLarge = () =>
    new OutboundError("too_large", `The response is larger than ${options.maxBytes} bytes.`);

  function toHeaders(res: http.IncomingMessage, decoded: boolean): Headers {
    const headers = new Headers();
    for (const [name, value] of Object.entries(res.headers)) {
      if (value === undefined) continue;
      if (decoded && (name === "content-encoding" || name === "content-length")) continue;
      try {
        if (Array.isArray(value)) for (const v of value) headers.append(name, v);
        else headers.set(name, value);
      } catch {
        // A header value Headers refuses is dropped.
      }
    }
    return headers;
  }

  async function fetchOnce(input: string): Promise<SafeResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs);
    const { signal } = controller;
    let res: http.IncomingMessage | undefined;
    try {
      let url = parseUrl(input);
      for (let redirects = 0; ; redirects++) {
        checkLiteralHost(url);
        res = await sendRequest(url, signal);
        const status = res.statusCode ?? 0;
        const location = res.headers.location;

        if (REDIRECT_STATUSES.has(status) && location) {
          res.destroy();
          res = undefined;
          if (redirects >= options.maxRedirects) {
            throw new OutboundError(
              "too_many_redirects",
              `More than ${options.maxRedirects} redirects.`,
            );
          }
          url = resolveRedirect(url, location);
          continue;
        }

        if (status < 200 || status > 299) {
          throw new OutboundError("bad_status", `The server answered with status ${status}.`);
        }

        const declared = Number(res.headers["content-length"]);
        if (Number.isFinite(declared) && declared > options.maxBytes) throw tooLarge();

        const encoded = (res.headers["content-encoding"] ?? "identity").trim().toLowerCase();
        const body = await readBody(res, signal);
        return {
          url: url.href,
          status,
          headers: toHeaders(res, encoded !== "identity" && encoded !== ""),
          body,
        };
      }
    } catch (err) {
      throw toOutboundError(err, signal.aborted);
    } finally {
      clearTimeout(timer);
      res?.destroy();
    }
  }

  return {
    fetch: fetchOnce,
    async fetchJson(url) {
      const response = await fetchOnce(url);
      let json: unknown;
      try {
        json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(response.body));
      } catch {
        throw new OutboundError("bad_body", "The response is not valid JSON.");
      }
      return { url: response.url, json };
    },
  };
}

function toOutboundError(err: unknown, aborted: boolean): OutboundError {
  if (err instanceof OutboundError) return err;
  if (aborted) return new OutboundError("timeout", "The request timed out.");
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "string" && code.startsWith("Z_")) {
    return new OutboundError("bad_body", "The response body could not be decompressed.");
  }
  return new OutboundError(
    "network",
    typeof code === "string" ? `The request failed (${code}).` : "The request failed.",
  );
}
