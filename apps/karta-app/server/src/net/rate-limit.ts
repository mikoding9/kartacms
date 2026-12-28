/**
 * In-memory, fixed-window rate limits (D-121), per replica. A key (a client
 * address, an email address) gets `limit` hits per window; the window starts
 * at the key's first hit. Memory is bounded: expired keys are swept, and at
 * the cap the oldest key is dropped.
 */
import type { Context, MiddlewareHandler } from "hono";
import { errorJson } from "../errors.js";

export type RateDecision = { ok: true } | { ok: false; retryAfterSeconds: number };

export interface RateLimiter {
  /** Counts one hit for the key. */
  hit(key: string): RateDecision;
}

export interface FixedWindowOptions {
  limit: number;
  windowMs: number;
  /** Keys kept at most; 10 000 by default. */
  maxKeys?: number;
  now?: (() => number) | undefined;
}

interface Window {
  count: number;
  resetAt: number;
}

export function fixedWindowLimiter(
  options: FixedWindowOptions,
): RateLimiter & { size(): number; isFull(key: string): boolean } {
  const now = options.now ?? Date.now;
  const maxKeys = options.maxKeys ?? 10_000;
  const windows = new Map<string, Window>();
  let nextSweep = 0;

  function sweep(t: number) {
    for (const [key, w] of windows) if (w.resetAt <= t) windows.delete(key);
    nextSweep = t + options.windowMs;
  }

  return {
    size: () => windows.size,
    /** Whether the next hit would be over the limit; counts nothing. */
    isFull(key) {
      const w = windows.get(key);
      return w !== undefined && w.resetAt > now() && w.count >= options.limit;
    },
    hit(key) {
      const t = now();
      if (t >= nextSweep) sweep(t);
      let w = windows.get(key);
      if (!w || w.resetAt <= t) {
        if (w) windows.delete(key);
        else if (windows.size >= maxKeys) {
          sweep(t);
          // Still full: drop the oldest key (Map keeps insertion order).
          if (windows.size >= maxKeys) {
            const oldest = windows.keys().next();
            if (!oldest.done) windows.delete(oldest.value);
          }
        }
        w = { count: 0, resetAt: t + options.windowMs };
        windows.set(key, w);
      }
      w.count += 1;
      if (w.count <= options.limit) return { ok: true };
      return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((w.resetAt - t) / 1000)) };
    },
  };
}

/** "Too many attempts. Try again in 3 minutes." (seconds under a minute). */
export function rateLimitMessage(retryAfterSeconds: number): string {
  const wait =
    retryAfterSeconds < 60
      ? plural(retryAfterSeconds, "second")
      : plural(Math.ceil(retryAfterSeconds / 60), "minute");
  return `Too many attempts. Try again in ${wait}.`;
}

const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;

/** The 429 answer (D-111 shape) with `Retry-After`. */
export function rateLimited(c: Context, retryAfterSeconds: number): Response {
  c.header("Retry-After", String(retryAfterSeconds));
  return c.json(errorJson("rate_limited", rateLimitMessage(retryAfterSeconds)), 429);
}

/** Middleware: one hit per request on `limiter`, keyed by `keyOf`. */
export function rateLimit(limiter: RateLimiter, keyOf: (c: Context) => string): MiddlewareHandler {
  return async (c, next) => {
    const decision = limiter.hit(keyOf(c));
    if (!decision.ok) return rateLimited(c, decision.retryAfterSeconds);
    await next();
  };
}

/** The limits of D-121. */
export interface RateLimits {
  /** `POST /api/auth/sign-in/*`, per client address. */
  signIn: RateLimiter;
  /** Wrong passwords per email address, from everywhere (D-223). When full, `signInGuessed` holds. */
  wrongPasswords: RateLimiter & { isFull(key: string): boolean };
  /**
   * `POST /api/auth/sign-in/email` for such an address, per client: fewer tries for
   * each, instead of none for all, or anyone could keep a person out by guessing.
   */
  signInGuessed: RateLimiter;
  /** Bad API keys on /api, per client address (D-172): their own, so they never use up sign-in. */
  badKeys: RateLimiter;
  /** MCP tools that change something, per API key (D-245): for an agent that goes round in circles. */
  mcpWrites: RateLimiter;
  /** `POST /api/invitations/{token}`, per client address (D-223). */
  invitations: RateLimiter;
  /** Every other `POST /api/auth/*`, per client address. */
  auth: RateLimiter;
  /** `POST /api/password-resets`, per client address: over it, 429. */
  resetsByAddress: RateLimiter;
  /** `POST /api/password-resets`, per email address: over it, the usual 202 and no email. */
  resetsByEmail: RateLimiter;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** The production limits (D-121). */
export function createRateLimits(now?: () => number): RateLimits {
  return {
    signIn: fixedWindowLimiter({ limit: 10, windowMs: MINUTE, now }),
    wrongPasswords: fixedWindowLimiter({
      limit: 30,
      windowMs: 10 * MINUTE,
      maxKeys: 50_000,
      now,
    }),
    signInGuessed: fixedWindowLimiter({ limit: 3, windowMs: 5 * MINUTE, now }),
    badKeys: fixedWindowLimiter({ limit: 10, windowMs: MINUTE, now }),
    mcpWrites: fixedWindowLimiter({ limit: 60, windowMs: MINUTE, now }),
    invitations: fixedWindowLimiter({ limit: 10, windowMs: MINUTE, now }),
    auth: fixedWindowLimiter({ limit: 60, windowMs: MINUTE, now }),
    resetsByAddress: fixedWindowLimiter({ limit: 10, windowMs: HOUR, now }),
    resetsByEmail: fixedWindowLimiter({ limit: 3, windowMs: HOUR, now }),
  };
}
