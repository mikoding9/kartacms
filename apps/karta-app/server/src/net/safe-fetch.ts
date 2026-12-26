/**
 * The outbound HTTP guard (AGENTS.md rule 13). Every request kartaCMS makes to
 * a URL an admin typed goes through a SafeFetcher, which:
 *
 * - accepts only http: and https: URLs without credentials;
 * - refuses internal, private, link-local and otherwise special addresses
 *   (unless `allowPrivate`, or the proxy's allowlist, D-094), checked on the
 *   address the socket actually connects to: host names are resolved inside
 *   the socket's `lookup` hook (by ./resolve.ts, D-223) and every resolved address is checked there, so
 *   DNS rebinding between a check and the connect is not possible; literal IPs
 *   are checked before connecting. Cloud metadata addresses are always refused;
 * - follows redirects by hand, re-checking every hop, and refuses
 *   https → http downgrades; per-request headers are dropped on a redirect to
 *   another origin;
 * - bounds the whole operation (all hops and the body) by one timeout;
 * - bounds the body, after decompression, by `maxBytes`.
 *
 * `createDownloader` (D-176) does the same for a file too big for memory: it
 * hands the body over piece by piece.
 *
 * Any port is allowed: basemap and tile servers often run on 8080 and the
 * like, and the address checks are what protect internal services.
 *
 * Basemap fetches open a fresh socket per request. The remote-layer proxy
 * (`createProxyFetcher`, D-092) pools keep-alive sockets per upstream origin;
 * the lookup hook sits on the pooled agent, so every new connection is checked
 * the same way and a reused socket was checked when it was made.
 *
 * Every failure is an OutboundError; no raw error escapes. Messages never
 * hold the URL: callers may show them to admins.
 */

import type { LookupOptions } from "node:dns";
import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { pipeline as pipelineTo, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import { type AllowPrivate, isAllowedAddress, isMetadataAddress } from "./addresses.js";
import { HostLimiter } from "./limiter.js";
import { createResolver, type HostResolver } from "./resolve.js";
import {
  type Download,
  type Downloader,
  type DownloadInit,
  OutboundError,
  type SafeFetcher,
  type SafeFetchInit,
  type SafeFetchOptions,
  type SafeResponse,
} from "./types.js";

export { isAllowedAddress, isMetadataAddress } from "./addresses.js";

export type { HostResolver } from "./resolve.js";

/**
 * Test seam, deliberately not part of the public contract in ./types.ts.
 * Production code calls createSafeFetcher(options) without it.
 */
export interface SafeFetchInternals {
  /** Replaces DNS resolution (default: ./resolve.ts). */
  lookup?: HostResolver | undefined;
  /** Addresses for which this returns true are allowed even if private. */
  allowAddress?: ((address: string) => boolean) | undefined;
}

const USER_AGENT = "kartaCMS";
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

// ---------------------------------------------------------------------------
// Per-request headers

/**
 * Header names the guard never sends from a caller: the ones it sets itself
 * (Host, Range, Accept-Encoding), framing and hop-by-hop headers, and Cookie.
 */
const FORBIDDEN_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authenticate",
  "proxy-authorization",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "expect",
  "cookie",
  "range",
  "accept-encoding",
]);

/** An RFC 9110 token. */
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** Whether a caller may set this header on an outbound request. */
export function isAllowedHeaderName(name: string): boolean {
  return name.length <= 256 && TOKEN.test(name) && !FORBIDDEN_HEADERS.has(name.toLowerCase());
}

/** No CR, LF, NUL or other control characters (a tab is fine), at most 8 KiB. */
export function isAllowedHeaderValue(value: string): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: that is the check.
  return value.length <= 8192 && !/[\u0000-\u0008\u000a-\u001f\u007f]/.test(value);
}

/** The caller's headers, checked; throws bad_header without echoing the value. */
function checkedHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (!isAllowedHeaderName(name)) {
      throw new OutboundError("bad_header", "A request header name is not allowed.");
    }
    if (typeof value !== "string" || !isAllowedHeaderValue(value)) {
      throw new OutboundError("bad_header", "A request header value is not allowed.");
    }
    out[name.toLowerCase()] = value;
  }
  return out;
}

function checkedRange(
  range: SafeFetchInit["range"],
): { offset: number; length: number } | undefined {
  if (range === undefined) return undefined;
  const { offset, length } = range;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1) {
    throw new OutboundError("bad_header", "The byte range is not valid.");
  }
  return { offset, length };
}

// ---------------------------------------------------------------------------
// URL checks

export function hostOf(url: URL): string {
  const h = url.hostname;
  return h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h;
}

/** Parses and checks a URL's syntax (not its address). */
export function parseUrl(input: string, base?: URL): URL {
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

/** What the shared core needs; the two public constructors fill it in. */
interface CoreOptions {
  timeoutMs: number;
  maxBytes: number;
  maxRedirects: number;
  accept: string | undefined;
  resolveHost: HostResolver;
  /** Whether a connection to `address`, reached for `hostname`, is allowed. */
  allowed: (address: string, hostname: string) => boolean;
  /** Pooled agents (the proxy), or undefined for a fresh socket per request. */
  agents?: AgentPool | undefined;
  /** Per-host concurrency (the proxy). */
  limiter?: HostLimiter | undefined;
}

export const blocked = () =>
  new OutboundError("blocked_address", "The host resolves to an address that is not allowed.");

/**
 * The socket lookup hook: resolves the name and refuses it unless every
 * address is allowed. Errors are OutboundErrors; Node hands the same object
 * to the request's error event.
 */
export function guardedLookup(
  resolveHost: HostResolver,
  allowed: (address: string, hostname: string) => boolean,
): LookupFunction {
  return (hostname, lookupOptions: LookupOptions, callback) => {
    resolveHost(hostname).then(
      (all) => {
        const family = lookupOptions.family;
        const wanted = family === 4 || family === 6 ? all.filter((a) => a.family === family) : all;
        const first = wanted[0];
        if (!first) {
          callback(new OutboundError("network", "The host name could not be resolved."), "", 0);
          return;
        }
        // Every address must be allowed, not just the first: the socket may
        // try them all (happy eyeballs).
        if (!wanted.every((a) => allowed(a.address, hostname))) {
          callback(blocked(), "", 0);
          return;
        }
        if (lookupOptions.all) callback(null, wanted);
        else callback(null, first.address, first.family);
      },
      () => callback(new OutboundError("network", "The host name could not be resolved."), "", 0),
    );
  };
}

/**
 * Keep-alive agents, one per upstream origin, at most `maxAgents` (the least
 * recently used is destroyed). Each agent's `lookup` is the guard's: Node
 * applies agent options over request options, so no request can bypass it.
 */
class AgentPool {
  private readonly agents = new Map<string, http.Agent>();

  constructor(
    private readonly lookup: LookupFunction,
    private readonly options: { maxSockets: number; idleTimeoutMs: number; maxAgents: number },
  ) {}

  get(url: URL): http.Agent {
    const origin = url.origin;
    const hit = this.agents.get(origin);
    if (hit) {
      this.agents.delete(origin);
      this.agents.set(origin, hit);
      return hit;
    }
    const agentOptions = {
      keepAlive: true,
      maxSockets: this.options.maxSockets,
      maxFreeSockets: this.options.maxSockets,
      // Idle sockets are closed after this; active requests have their own timeout.
      timeout: this.options.idleTimeoutMs,
      scheduling: "lifo" as const,
      lookup: this.lookup,
    };
    const agent =
      url.protocol === "https:" ? new https.Agent(agentOptions) : new http.Agent(agentOptions);
    this.agents.set(origin, agent);
    for (const [key, old] of this.agents) {
      if (this.agents.size <= this.options.maxAgents) break;
      this.agents.delete(key);
      old.destroy();
    }
    return agent;
  }

  destroy(): void {
    for (const agent of this.agents.values()) agent.destroy();
    this.agents.clear();
  }
}

type Allowed = CoreOptions["allowed"];

interface Core extends SafeFetcher {
  check(url: string, allowed?: Allowed): Promise<void>;
  /** `ownAllowed` replaces `allowed` for the address's own origin. */
  download<T>(
    url: string,
    init: DownloadInit,
    consume: (file: Download) => Promise<T>,
    ownAllowed?: Allowed,
  ): Promise<T | null>;
}

function createCore(core: CoreOptions): Core {
  /** Refuses a literal-IP host before any connection is attempted. */
  function checkLiteralHost(url: URL, allowed: Allowed): void {
    const host = hostOf(url);
    if (isIP(host) !== 0 && !allowed(host, host)) throw blocked();
  }

  function sendRequest(
    url: URL,
    headers: Record<string, string>,
    signal: AbortSignal,
    allowed: Allowed,
  ): Promise<http.IncomingMessage> {
    return new Promise((resolve, reject) => {
      const transport = url.protocol === "https:" ? https : http;
      let req: http.ClientRequest;
      try {
        req = transport.request(
          url,
          {
            method: "GET",
            // A fresh socket per request runs `lookup` every time; a pooled
            // agent carries the same `lookup` for every socket it opens.
            agent: core.agents ? core.agents.get(url) : false,
            lookup: guardedLookup(core.resolveHost, allowed),
            signal,
            headers,
          },
          resolve,
        );
      } catch {
        reject(new OutboundError("bad_url", "The URL cannot be requested."));
        return;
      }
      req.on("error", reject);
      req.end();
    });
  }

  /** What undoes the answer's Content-Encoding; undefined for a plain body. */
  function decoderFor(
    res: http.IncomingMessage,
  ): zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | undefined {
    const encoding = (res.headers["content-encoding"] ?? "identity").trim().toLowerCase();
    if (encoding === "gzip" || encoding === "x-gzip") return zlib.createGunzip();
    if (encoding === "deflate") return zlib.createInflate();
    if (encoding === "br") return zlib.createBrotliDecompress();
    if (encoding === "identity" || encoding === "") return undefined;
    throw new OutboundError("bad_body", "The response has an unsupported content encoding.");
  }

  async function readBody(
    res: http.IncomingMessage,
    signal: AbortSignal,
    decode: boolean,
  ): Promise<Uint8Array> {
    const chunks: Buffer[] = [];
    let total = 0;
    const sink = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        total += chunk.length;
        if (total > core.maxBytes) {
          callback(tooLarge());
          return;
        }
        chunks.push(chunk);
        callback();
      },
    });

    const decoder = decode ? decoderFor(res) : undefined;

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
    new OutboundError("too_large", `The response is larger than ${core.maxBytes} bytes.`);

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

  /** The slice a range request asked for, from a 206 or a whole-body 200. */
  function rangeBody(
    res: http.IncomingMessage,
    body: Uint8Array,
    range: { offset: number; length: number },
  ): Uint8Array {
    if (res.statusCode === 206) {
      const m = /^bytes\s+(\d+)-(\d+)\//i.exec(res.headers["content-range"] ?? "");
      if (!m || Number(m[1]) !== range.offset) {
        throw new OutboundError("bad_body", "The server answered with another byte range.");
      }
      return body.subarray(0, range.length);
    }
    return body.subarray(range.offset, range.offset + range.length);
  }

  /**
   * Sends the request and follows redirects by hand, checking every hop. The
   * caller reads the answer, or destroys it.
   */
  async function follow(
    start: URL,
    request: {
      headers: Record<string, string>;
      /** Dropped on another origin: a secret in a header never follows a redirect there. */
      ownOrigin: Record<string, string>;
      sameOriginOnly?: boolean | undefined;
      ownAllowed?: Allowed | undefined;
    },
    signal: AbortSignal,
  ): Promise<{ res: http.IncomingMessage; url: URL }> {
    let url = start;
    for (let redirects = 0; ; redirects++) {
      const own = url.origin === start.origin;
      const allowed = (own ? request.ownAllowed : undefined) ?? core.allowed;
      checkLiteralHost(url, allowed);
      const res = await sendRequest(
        url,
        { ...request.headers, ...(own ? request.ownOrigin : {}) },
        signal,
        allowed,
      );
      const location = res.headers.location;
      if (!REDIRECT_STATUSES.has(res.statusCode ?? 0) || !location) return { res, url };
      res.destroy();
      if (redirects >= core.maxRedirects) {
        throw new OutboundError("too_many_redirects", `More than ${core.maxRedirects} redirects.`);
      }
      url = resolveRedirect(url, location);
      if (request.sameOriginOnly && url.origin !== start.origin) {
        throw new OutboundError("bad_url", "A redirect to another server is not allowed here.");
      }
    }
  }

  const badStatus = (status: number) =>
    new OutboundError("bad_status", `The server answered with status ${status}.`, status);

  async function fetchOnce(input: string, init: SafeFetchInit = {}): Promise<SafeResponse> {
    const controller = new AbortController();
    const { signal } = controller;
    const onAbort = () => controller.abort();
    if (init.signal?.aborted) controller.abort();
    init.signal?.addEventListener("abort", onAbort, { once: true });
    let timer: NodeJS.Timeout | undefined;
    let res: http.IncomingMessage | undefined;
    let consumed = false;
    let release: (() => void) | undefined;
    try {
      const start = parseUrl(input);
      const extra = checkedHeaders(init.headers);
      const range = checkedRange(init.range);
      if (core.limiter) release = await core.limiter.acquire(hostOf(start), signal);
      // The timeout runs from when the request may start, not while queued.
      timer = setTimeout(() => controller.abort(), core.timeoutMs);
      const headers: Record<string, string> = {
        "user-agent": USER_AGENT,
        accept: init.accept ?? core.accept ?? "*/*",
        "accept-encoding": range ? "identity" : "gzip, deflate, br",
      };
      if (range) headers.range = `bytes=${range.offset}-${range.offset + range.length - 1}`;
      const answer = await follow(
        start,
        { headers, ownOrigin: extra, sameOriginOnly: init.sameOriginOnly },
        signal,
      );
      res = answer.res;
      const status = res.statusCode ?? 0;
      if (status < 200 || status > 299) throw badStatus(status);

      const declared = Number(res.headers["content-length"]);
      if (Number.isFinite(declared) && declared > core.maxBytes) throw tooLarge();

      const encoded = range
        ? "identity"
        : (res.headers["content-encoding"] ?? "identity").trim().toLowerCase();
      let body = await readBody(res, signal, !range);
      consumed = true;
      if (range) body = rangeBody(res, body, range);
      return {
        url: answer.url.href,
        status,
        headers: toHeaders(res, encoded !== "identity" && encoded !== ""),
        body,
      };
    } catch (err) {
      throw toOutboundError(err, signal.aborted);
    } finally {
      clearTimeout(timer);
      init.signal?.removeEventListener("abort", onAbort);
      // A fully read body leaves a pooled socket free for the next request.
      if (!consumed) res?.destroy();
      release?.();
    }
  }

  async function check(input: string, allowed: Allowed = core.allowed): Promise<void> {
    const url = parseUrl(input);
    checkLiteralHost(url, allowed);
    const host = hostOf(url);
    if (isIP(host) !== 0) return;
    const found = await core.resolveHost(host).catch(() => []);
    if (found.length === 0) {
      throw new OutboundError("network", "The host name could not be resolved.");
    }
    if (!found.every((a) => allowed(a.address, host))) throw blocked();
  }

  const download: Core["download"] = async (input, init, consume, ownAllowed) => {
    const controller = new AbortController();
    const { signal } = controller;
    const abort = () => controller.abort();
    if (init.signal?.aborted) abort();
    init.signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, core.timeoutMs);
    /** Waits for the server, at most `idleTimeoutMs`; every failure is an OutboundError. */
    async function hear<T>(wait: Promise<T>): Promise<T> {
      const idle = setTimeout(abort, init.idleTimeoutMs);
      try {
        return await wait;
      } catch (err) {
        throw toOutboundError(err, signal.aborted);
      } finally {
        clearTimeout(idle);
      }
    }
    let res: http.IncomingMessage | undefined;
    try {
      const { etag, lastModified } = init.unlessMatches ?? {};
      // They say nothing secret, so they go along on every hop.
      const conditional = checkedHeaders({
        ...(etag ? { "if-none-match": etag } : {}),
        ...(lastModified ? { "if-modified-since": lastModified } : {}),
      });
      const answer = await hear(
        follow(
          parseUrl(input),
          {
            headers: {
              "user-agent": USER_AGENT,
              accept: "*/*",
              "accept-encoding": "gzip, deflate, br",
              ...conditional,
            },
            ownOrigin: { ...checkedHeaders(init.headers), ...conditional },
            ownAllowed,
          },
          signal,
        ),
      );
      res = answer.res;
      const status = res.statusCode ?? 0;
      if (status === 304 && Object.keys(conditional).length > 0) return null;
      // Only a whole file: not a part of one (206), nor nothing (204).
      if (status !== 200) throw badStatus(status);
      const declared = res.headers["content-length"];
      if (declared !== undefined && Number(declared) > core.maxBytes) throw tooLarge();
      if (
        declared === undefined &&
        !/(^|,)\s*chunked\s*$/i.test(res.headers["transfer-encoding"] ?? "")
      ) {
        // The end of such a body is the end of the connection, however it came about.
        throw new OutboundError(
          "bad_body",
          "The server doesn't say how long the file is, so a download cut short would look complete.",
        );
      }
      const decoder = decoderFor(res);
      // An error of either side reaches the iterator of the last one.
      const source = decoder ? pipelineTo(res, decoder, () => {}) : res;
      const body = async function* (): AsyncGenerator<Uint8Array> {
        const pieces = source[Symbol.asyncIterator]();
        let total = 0;
        // Of waiting for the server: what the reader does meanwhile isn't its fault.
        // Nor is the time before the first piece, when the file is being made:
        // `hear` limits that.
        let waitedMs = 0;
        for (;;) {
          const asked = performance.now();
          const piece = await hear(pieces.next() as Promise<IteratorResult<Buffer>>);
          if (total > 0) waitedMs += performance.now() - asked;
          if (piece.done) return;
          total += piece.value.length;
          if (total > core.maxBytes) throw tooLarge();
          const { slowest } = init;
          if (
            slowest &&
            waitedMs > slowest.afterMs &&
            total < (slowest.bytesPerSecond * waitedMs) / 1000
          ) {
            throw new OutboundError(
              "too_slow",
              `The server sends the file too slowly: less than ${Math.round(slowest.bytesPerSecond / 1000)} KB a second.`,
            );
          }
          yield piece.value;
        }
      };
      return await consume({
        url: answer.url.href,
        headers: toHeaders(res, decoder !== undefined),
        body: body(),
      });
    } finally {
      clearTimeout(timer);
      init.signal?.removeEventListener("abort", abort);
      res?.destroy();
      // Ends a request that is still waiting for its answer.
      abort();
    }
  };

  return {
    check,
    download,
    fetch: fetchOnce,
    async fetchJson(url, init) {
      const response = await fetchOnce(url, init);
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

/** Without a thread for names that a person typed (D-223). */
export function defaultResolver(allowPrivate?: AllowPrivate): HostResolver {
  return createResolver({ isListed: allowPrivate && ((host) => allowPrivate.names(host)) });
}

/** The basemap fetcher (D-070): a fresh socket per request. */
export function createSafeFetcher(
  options: SafeFetchOptions,
  internals: SafeFetchInternals = {},
): SafeFetcher {
  return createCore({
    timeoutMs: options.timeoutMs,
    maxBytes: options.maxBytes,
    maxRedirects: options.maxRedirects,
    accept: options.accept,
    resolveHost: internals.lookup ?? defaultResolver(),
    allowed: (address) =>
      internals.allowAddress?.(address) === true
        ? !isMetadataAddress(address)
        : isAllowedAddress(address, options.allowPrivate),
  });
}

/** Settings of the remote-layer proxy's fetcher (D-092, D-094), from `KARTA_PROXY_*`. */
export interface ProxyFetchOptions {
  /** Whole request, including redirects and the body; not the queue wait. */
  timeoutMs: number;
  /** Largest tile, or largest range read. */
  maxBytes: number;
  /** Default 3. */
  maxRedirects?: number | undefined;
  /** Internal hosts the operator allows (KARTA_PROXY_ALLOW_PRIVATE). */
  allowPrivate: AllowPrivate;
  /** Requests in flight per upstream host; also the pooled sockets per origin. */
  maxInFlight: number;
  /** Requests waiting per host once `maxInFlight` are in flight. */
  queue: number;
  queueTimeoutMs: number;
  /** Idle keep-alive sockets close after this; default 30 s. */
  idleTimeoutMs?: number | undefined;
  /** Upstream origins with a pool; default 256. */
  maxAgents?: number | undefined;
  /** Body limit of `probe` (documents: capabilities, TileJSON); default 2 MiB. */
  probeMaxBytes?: number | undefined;
}

/** The proxy's fetcher, plus the fresh-socket one its probes use. */
export interface ProxyFetcher extends SafeFetcher {
  /**
   * For the probes (D-091): same allowlist and timeout, a fresh socket per
   * request, no per-host queue, and the smaller `probeMaxBytes`.
   */
  readonly probe: SafeFetcher;
  /** The per-host limiter, for tests and metrics. */
  readonly limiter: HostLimiter;
  /** Closes the pooled sockets. */
  close(): void;
}

/** The remote-layer proxy's fetcher (D-092): pooled per origin, limited per host. */
export function createProxyFetcher(
  options: ProxyFetchOptions,
  internals: Pick<SafeFetchInternals, "lookup"> = {},
): ProxyFetcher {
  const resolveHost = internals.lookup ?? defaultResolver(options.allowPrivate);
  const allowed = (address: string, hostname: string): boolean =>
    isAllowedAddress(address, false) || options.allowPrivate.allows(hostname, address);
  const maxRedirects = options.maxRedirects ?? 3;
  const agents = new AgentPool(guardedLookup(resolveHost, allowed), {
    maxSockets: options.maxInFlight,
    idleTimeoutMs: options.idleTimeoutMs ?? 30_000,
    maxAgents: options.maxAgents ?? 256,
  });
  const limiter = new HostLimiter({
    maxInFlight: options.maxInFlight,
    queue: options.queue,
    queueTimeoutMs: options.queueTimeoutMs,
  });
  const pooled = createCore({
    timeoutMs: options.timeoutMs,
    maxBytes: options.maxBytes,
    maxRedirects,
    accept: undefined,
    resolveHost,
    allowed,
    agents,
    limiter,
  });
  const probe = createCore({
    timeoutMs: options.timeoutMs,
    maxBytes: options.probeMaxBytes ?? 2 * 1024 * 1024,
    maxRedirects,
    accept: undefined,
    resolveHost,
    allowed,
  });
  return { ...pooled, probe, limiter, close: () => agents.destroy() };
}

/** Settings of `createDownloader` (D-176). */
export interface DownloaderOptions {
  /** The whole download, redirects included, and what the caller does with it meanwhile. */
  timeoutMs: number;
  /** Largest file, after decompression. */
  maxBytes: number;
  /** Default 5: files are often behind a redirect or two. */
  maxRedirects?: number | undefined;
  /** Internal hosts for addresses an admin set (KARTA_PROXY_ALLOW_PRIVATE). */
  allowPrivate: AllowPrivate;
}

/**
 * Fetches files for schedules (D-176), a fresh socket per request. Private
 * addresses are refused at every hop. Only the origin of an address that an
 * admin approved on an internal host (`byAdmin`) may be one of the operator's
 * list: a server that is approved can't lead to another one inside.
 */
export function createDownloader(
  options: DownloaderOptions,
  internals: SafeFetchInternals = {},
): Downloader {
  const anywhere = (address: string): boolean =>
    isAllowedAddress(address, false) ||
    (internals.allowAddress?.(address) === true && !isMetadataAddress(address));
  const core = createCore({
    timeoutMs: options.timeoutMs,
    maxBytes: options.maxBytes,
    maxRedirects: options.maxRedirects ?? 5,
    accept: undefined,
    resolveHost: internals.lookup ?? defaultResolver(options.allowPrivate),
    allowed: anywhere,
  });
  const approved: Allowed = (address, hostname) =>
    anywhere(address) || options.allowPrivate.allows(hostname, address);
  return {
    check: (url, { byAdmin }) => core.check(url, byAdmin ? approved : undefined),
    download: (url, init, consume) =>
      core.download(url, init, consume, init.byAdmin ? approved : undefined),
  };
}

export function toOutboundError(err: unknown, aborted: boolean): OutboundError {
  if (err instanceof OutboundError) return err;
  // Happy eyeballs may wrap the per-address errors.
  if (err instanceof AggregateError) {
    const inner = err.errors.find((e) => e instanceof OutboundError);
    if (inner) return inner;
  }
  if (aborted) return new OutboundError("timeout", "The request timed out.");
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "string" && code.startsWith("Z_")) {
    return new OutboundError("bad_body", "The response body could not be decompressed.");
  }
  return new OutboundError(
    "network",
    typeof code === "string" && /^[A-Z_]{1,40}$/.test(code)
      ? `The request failed (${code}).`
      : "The request failed.",
  );
}
