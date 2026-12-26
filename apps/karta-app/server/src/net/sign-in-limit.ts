/** The limit on guessing one person's password from many addresses (D-223). */
import type { MiddlewareHandler } from "hono";
import type { ClientAddress } from "./client-address.js";
import { type RateLimits, rateLimited } from "./rate-limit.js";

/** No account has a longer one, and the limits keep what they count in memory. */
const MAX_EMAIL = 320;

/** The address someone signs in with, read as better-auth does: from JSON or a form. */
async function emailOf(request: Request): Promise<string | undefined> {
  const type = request.headers.get("content-type")?.toLowerCase() ?? "";
  const text = await request.text();
  let email: unknown;
  if (type.includes("application/x-www-form-urlencoded")) {
    // The last of several counts, there as here.
    email = new URLSearchParams(text).getAll("email").at(-1);
  } else {
    try {
      email = (JSON.parse(text) as { email?: unknown } | null)?.email;
    } catch {
      return undefined;
    }
  }
  if (typeof email !== "string" || email.length > MAX_EMAIL) return undefined;
  return email.toLowerCase();
}

/** On `POST /auth/sign-in/email`, after the limit per client address. */
export function limitGuessing(limits: RateLimits, addressOf: ClientAddress): MiddlewareHandler {
  return async (c, next) => {
    const email = await emailOf(c.req.raw.clone());
    if (email === undefined) return next();
    if (limits.wrongPasswords.isFull(email)) {
      const decision = limits.signInGuessed.hit(`${addressOf(c)} ${email}`);
      if (!decision.ok) return rateLimited(c, decision.retryAfterSeconds);
    }
    await next();
    if (c.res.status === 401) limits.wrongPasswords.hit(email);
  };
}
