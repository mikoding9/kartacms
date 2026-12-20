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
  | "too_large"
  | "too_many_redirects"
  | "bad_status" // a final status outside 200-299
  | "bad_body" // e.g. not JSON when JSON was asked for
  | "network";

export class OutboundError extends Error {
  constructor(
    readonly code: OutboundErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "OutboundError";
  }
}

export interface SafeResponse {
  /** The URL that answered, after redirects. */
  url: string;
  status: number;
  headers: Headers;
  body: Uint8Array;
}

export interface SafeFetcher {
  fetch(url: string): Promise<SafeResponse>;
  /** fetch, then JSON.parse of the body as UTF-8; a parse failure is bad_body. */
  fetchJson(url: string): Promise<{ url: string; json: unknown }>;
}
