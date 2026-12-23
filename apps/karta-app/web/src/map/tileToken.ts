/**
 * The SPA's one tile token (D-044). Admin sessions never go on the tile path:
 * maps send a short-lived token from POST /api/tile-tokens instead, and this
 * module exchanges it, shares it between all maps and refreshes it before it
 * expires while at least one map is mounted.
 */
import { useEffect } from "react";
import { create } from "zustand";
import { ApiError, api } from "../api/client.ts";
import type { TileToken } from "../api/types.ts";

/** Refresh this long before expiry. */
export const REFRESH_MARGIN_MS = 60_000;
/** After a failed background refresh, try again this much later. */
export const RETRY_MS = 15_000;

interface TileTokenState {
  token: string | null;
  /** Client-clock time (ms) at which the token expires. */
  expiresAt: number;
  /** Client-clock time (ms) from which the token counts as due for refresh. */
  refreshAt: number;
  error: ApiError | null;
}

const EMPTY: TileTokenState = { token: null, expiresAt: 0, refreshAt: 0, error: null };

export const useTileTokenStore = create<TileTokenState>(() => ({ ...EMPTY }));

let inflight: Promise<string> | null = null;
/** Bumped by clearTileToken so an exchange started before it cannot store its result. */
let generation = 0;
let retainers = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  return new ApiError(0, "unknown", error instanceof Error ? error.message : String(error));
}

function exchange(): Promise<string> {
  const started = generation;
  const promise = api<TileToken>("/api/tile-tokens", { method: "POST", body: {} })
    .then((result) => {
      // Use expiresIn on the client clock, so clock skew with the server does not matter.
      const lifetime = Math.max(0, result.expiresIn) * 1000;
      const now = Date.now();
      if (started === generation) {
        useTileTokenStore.setState({
          token: result.token,
          expiresAt: now + lifetime,
          // Short-lived tokens (≤ 2 min) refresh at half-life instead of 60 s before.
          refreshAt: now + Math.max(lifetime - REFRESH_MARGIN_MS, lifetime / 2),
          error: null,
        });
      }
      return result.token;
    })
    .catch((error: unknown) => {
      const apiError = toApiError(error);
      if (started === generation) useTileTokenStore.setState({ error: apiError });
      throw apiError;
    })
    .finally(() => {
      if (inflight === promise) inflight = null;
      schedule();
    });
  inflight = promise;
  return promise;
}

/**
 * A valid tile token: the current one, or a fresh exchange when there is none or
 * it expires within REFRESH_MARGIN_MS. Concurrent callers share one exchange.
 * Rejects with ApiError when the exchange fails.
 */
export function getTileToken(): Promise<string> {
  const { token, refreshAt } = useTileTokenStore.getState();
  if (token && Date.now() < refreshAt) return Promise.resolve(token);
  return inflight ?? exchange();
}

/** The current token, for synchronous readers such as MapLibre's transformRequest. */
export function currentTileToken(): string | undefined {
  return useTileTokenStore.getState().token ?? undefined;
}

/** Forget the token (call when a tile or style request answers 401), then getTileToken() again. */
export function clearTileToken(): void {
  generation += 1;
  inflight = null;
  useTileTokenStore.setState({ ...EMPTY });
  schedule();
}

/** Keeps the token fresh while a map is mounted. Returns the release function. */
export function retainTileToken(): () => void {
  retainers += 1;
  schedule();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    retainers -= 1;
    schedule();
  };
}

function schedule(): void {
  if (timer !== undefined) clearTimeout(timer);
  timer = undefined;
  if (retainers === 0 || inflight) return;
  const { token, refreshAt, error } = useTileTokenStore.getState();
  let delay: number;
  if (token) delay = Math.max(0, refreshAt - Date.now());
  else if (error) {
    // A 401 from /api means the admin session ended; the app handles that, no retry loop.
    if (error.status === 401) return;
    delay = RETRY_MS;
  } else delay = 0;
  timer = setTimeout(() => {
    timer = undefined;
    getTileToken().catch(() => {
      // Recorded in the store; schedule() plans the retry.
    });
  }, delay);
}

/**
 * Keeps the shared tile token fresh while the calling component is mounted and
 * returns the current token (undefined until the first exchange completes) and
 * the last exchange error.
 */
export function useTileToken(enabled = true): {
  token: string | undefined;
  error: ApiError | null;
} {
  useEffect(() => (enabled ? retainTileToken() : undefined), [enabled]);
  const token = useTileTokenStore((state) => state.token);
  const error = useTileTokenStore((state) => state.error);
  return { token: token ?? undefined, error };
}

/** Tests only: back to the initial state with no timers or retainers. */
export function resetTileTokenForTests(): void {
  retainers = 0;
  clearTileToken();
}

/** Where a map gets its tile token: the SPA's shared one, or another (e.g. "View as <team>"). */
export interface TileTokenSource {
  /** A valid token, exchanged when there is none or it is due. Rejects with ApiError. */
  get: () => Promise<string>;
  /** The current token, for MapLibre's synchronous transformRequest. */
  current: () => string | undefined;
  /** Forget the token, after a 401. */
  clear: () => void;
}

/** The SPA's shared token (the functions above). */
export const sharedTileTokenSource: TileTokenSource = {
  get: getTileToken,
  current: currentTileToken,
  clear: clearTileToken,
};

/**
 * A separate token from POST /api/tile-tokens with `body`, e.g. `{asTeam, layers: [id]}`
 * for an admin's preview of a layer as a team (D-084). `current()` starts a refresh
 * in the background once the token is due, and keeps answering the old one meanwhile.
 */
export function createTileTokenSource(body: Record<string, unknown>): TileTokenSource {
  let token: string | undefined;
  let refreshAt = 0;
  let pending: Promise<string> | null = null;

  const exchange = (): Promise<string> => {
    if (pending) return pending;
    const promise = api<TileToken>("/api/tile-tokens", { method: "POST", body })
      .then((result) => {
        const lifetime = Math.max(0, result.expiresIn) * 1000;
        token = result.token;
        refreshAt = Date.now() + Math.max(lifetime - REFRESH_MARGIN_MS, lifetime / 2);
        return result.token;
      })
      .catch((error: unknown) => {
        throw toApiError(error);
      })
      .finally(() => {
        if (pending === promise) pending = null;
      });
    pending = promise;
    return promise;
  };

  return {
    get: () => (token && Date.now() < refreshAt ? Promise.resolve(token) : exchange()),
    current: () => {
      if (token && Date.now() >= refreshAt) exchange().catch(() => undefined);
      return token;
    },
    clear: () => {
      token = undefined;
      refreshAt = 0;
    },
  };
}
