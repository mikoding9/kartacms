/**
 * The viewer's map token (D-044, D-072). A key-shared link exchanges its key
 * once for a short-lived tile token and refreshes it a minute before it
 * expires. The key goes only into the Authorization header of
 * POST /api/tile-tokens, without cookies; it is never put in a URL, an error
 * message or a log.
 */
import { APP_NAME } from "../brand/name.ts";

/** Refresh this long before expiry. */
export const REFRESH_MARGIN_MS = 60_000;
/** After a failed refresh that was not a refusal, try again this much later. */
export const RETRY_MS = 15_000;

/** The server refused the key: unknown, revoked or expired (401). */
export class KeyRejectedError extends Error {
  constructor() {
    super("The key was refused.");
    this.name = "KeyRejectedError";
  }
}

export interface ExchangedToken {
  token: string;
  /** Seconds, counted on the client's clock from the answer. */
  expiresIn: number;
}

type Fetch = typeof fetch;

/**
 * POST /api/tile-tokens with the key as a bearer, or, for `null`, with the
 * session cookie of a signed-in user (D-133: a map shared with their team).
 * Throws KeyRejectedError on 401.
 */
export async function exchangeKey(
  key: string | null,
  fetchImpl: Fetch = fetch,
): Promise<ExchangedToken> {
  let response: Response;
  try {
    response = await fetchImpl("/api/tile-tokens", {
      method: "POST",
      credentials: key === null ? "same-origin" : "omit",
      cache: "no-store",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        ...(key === null ? {} : { authorization: `Bearer ${key}` }),
      },
      body: "{}",
    });
  } catch {
    throw new Error(`${APP_NAME} cannot be reached.`);
  }
  if (response.status === 401) throw new KeyRejectedError();
  if (!response.ok) throw new Error(`The map token could not be obtained (${response.status}).`);
  const body = (await response.json().catch(() => null)) as Partial<ExchangedToken> | null;
  if (typeof body?.token !== "string" || typeof body.expiresIn !== "number") {
    throw new Error("The map token answer was not understood.");
  }
  return { token: body.token, expiresIn: body.expiresIn };
}

/** When to refresh a token valid for `expiresIn` seconds: a minute before, or at half-life. */
export function refreshDelay(expiresIn: number): number {
  const lifetime = Math.max(0, expiresIn) * 1000;
  return Math.max(lifetime - REFRESH_MARGIN_MS, lifetime / 2);
}

export interface MapTokenSource {
  /** The current token, for MapLibre's synchronous transformRequest. */
  current(): string | undefined;
  /** Resolves with the first token, or rejects (KeyRejectedError on a refused key). */
  ready: Promise<string>;
  /** Exchange again now (after a tile 401); concurrent calls share one exchange. */
  refresh(): Promise<string>;
  /** Stop refreshing. */
  stop(): void;
}

/**
 * Exchanges `key` (or the session, for `null`) and keeps the token fresh until `stop()`. A refusal at any
 * time calls `onRejected` and stops. Any other failure of a background refresh
 * is retried after RETRY_MS; a failed first exchange is left to the caller.
 */
export function startMapToken(
  key: string | null,
  options: { fetch?: Fetch; onRejected?: () => void } = {},
): MapTokenSource {
  const fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
  let token: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inflight: Promise<string> | null = null;
  let stopped = false;

  const schedule = (delay: number) => {
    if (timer !== undefined) clearTimeout(timer);
    timer = stopped
      ? undefined
      : setTimeout(() => {
          timer = undefined;
          refresh().catch(() => {
            // Handled in refresh: a refusal stops, anything else is retried.
          });
        }, delay);
  };

  const refresh = (): Promise<string> => {
    if (inflight) return inflight;
    const promise = exchangeKey(key, fetchImpl)
      .then((result) => {
        if (!stopped) {
          token = result.token;
          schedule(refreshDelay(result.expiresIn));
        }
        return result.token;
      })
      .catch((error: unknown) => {
        if (error instanceof KeyRejectedError) {
          token = undefined;
          if (!stopped) {
            stopped = true;
            options.onRejected?.();
          }
        } else if (token !== undefined) {
          // A background refresh: the current token may still be good for a while.
          schedule(RETRY_MS);
        }
        throw error;
      })
      .finally(() => {
        if (inflight === promise) inflight = null;
      });
    inflight = promise;
    return promise;
  };

  const ready = refresh();
  // The caller awaits `ready`; an unobserved rejection here must not be reported twice.
  ready.catch(() => {});

  return {
    current: () => token,
    ready,
    refresh,
    stop: () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
  };
}
