/**
 * Contract of the outbound HTTP guard (rule 13): every request kartaCMS makes
 * to a URL an admin typed (basemap styles now, remote-layer proxying later)
 * goes through it. Implemented in src/net/safe-fetch.ts.
 */

export interface SafeFetchOptions {
  /** Whole request, including redirects and reading the body. */
  timeoutMs: number;
  /** The body is refused beyond this many bytes, even without Content-Length. */
  maxBytes: number;
  maxRedirects: number;
  /** Loopback, private, link-local and similar addresses are refused unless true. */
  allowPrivate: boolean;
  /** Sent as the Accept header. */
  accept?: string | undefined;
}

export type OutboundErrorCode =
  | "bad_url" // not http(s), credentials in the URL, unparsable
  | "blocked_address" // resolves to an address that is not allowed
  | "timeout"
  | "too_slow" // a download below its least speed (D-176)
  | "too_large"
  | "too_many_redirects"
  | "bad_status" // a final status outside 200-299
  | "bad_body" // e.g. not JSON when JSON was asked for
  | "bad_header" // a per-request header the guard does not send
  | "busy" // the proxy's per-host limit and queue are full (D-092)
  | "network";

export class OutboundError extends Error {
  constructor(
    readonly code: OutboundErrorCode,
    message: string,
    /** The final status, for bad_status. */
    readonly status?: number,
  ) {
    super(message);
    this.name = "OutboundError";
  }
}

/** Per-request options. Nothing here comes from a client of kartaCMS (D-092). */
export interface SafeFetchInit {
  /**
   * Extra request headers. Names are checked (`isAllowedHeaderName`), values
   * may not hold control characters; a refused one is `bad_header`. They are
   * dropped on a redirect to another origin, so a secret never follows one.
   */
  headers?: Record<string, string> | undefined;
  /**
   * One byte range: sent as `Range: bytes=offset-(offset+length-1)`. A 206 is
   * taken as is, a 200 (a server that ignores ranges) is sliced. The body is
   * never decompressed (`Accept-Encoding: identity`).
   */
  range?: { offset: number; length: number } | undefined;
  /** Replaces the fetcher's Accept header for this request. */
  accept?: string | undefined;
  /** Aborts the request; reported as a timeout. */
  signal?: AbortSignal | undefined;
  /**
   * Refuse a redirect to another origin (`bad_url`). Set when the request
   * carries a secret, so one the upstream echoes into a Location (a query
   * parameter, say) is never sent elsewhere (D-093).
   */
  sameOriginOnly?: boolean | undefined;
}

export interface SafeResponse {
  /** The URL that answered, after redirects. */
  url: string;
  status: number;
  headers: Headers;
  body: Uint8Array;
}

export interface SafeFetcher {
  fetch(url: string, init?: SafeFetchInit): Promise<SafeResponse>;
  /** fetch, then JSON.parse of the body as UTF-8; a parse failure is bad_body. */
  fetchJson(url: string, init?: SafeFetchInit): Promise<{ url: string; json: unknown }>;
}

/** Options of one download (D-176). */
export interface DownloadInit {
  /**
   * An admin approved the address on an internal host, so the operator's list
   * applies to it: to its own origin only, never to where it redirects.
   */
  byAdmin: boolean;
  /** Checked and dropped on another origin, as in SafeFetchInit. */
  headers?: Record<string, string> | undefined;
  /** What the last file came with: an unchanged one is then not sent again. */
  unlessMatches?: { etag: string | null; lastModified: string | null } | undefined;
  /** How long the server may say nothing, before its answer or in the middle of the file. */
  idleTimeoutMs: number;
  /** The least average speed once the server has been sending for `afterMs`. */
  slowest?: { bytesPerSecond: number; afterMs: number } | undefined;
  /** Aborts the download; reported as a timeout. */
  signal?: AbortSignal | undefined;
}

/** A file on its way in. */
export interface Download {
  /** The URL that answered, after redirects. */
  url: string;
  headers: Headers;
  /**
   * The file, decompressed. It throws an OutboundError when the file is cut
   * short, too large or too slow: only a body read to its end is whole.
   */
  body: AsyncIterable<Uint8Array>;
}

export interface Downloader {
  /** Refuses an address the guard would refuse now, without a request to it. */
  check(url: string, options: { byAdmin: boolean }): Promise<void>;
  /**
   * Hands the file to `consume` as it arrives and resolves to its result; null,
   * without calling it, when the server says the file hasn't changed. Errors of
   * `consume` pass through; all others are OutboundErrors.
   */
  download<T>(
    url: string,
    init: DownloadInit,
    consume: (file: Download) => Promise<T>,
  ): Promise<T | null>;
}
