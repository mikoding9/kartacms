/**
 * How much of a request's body /api takes before it refuses (413 body_too_large).
 * Routes that take files or a whole map or style have a limit of their own, with a
 * message of their own, and are left to it.
 */
import type { MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { APP_NAME } from "../brand.js";
import { errorJson } from "../errors.js";

const MB = 1024 * 1024;

/** The largest JSON a route without a limit of its own needs: the parts of a big upload, under 1 MB. */
export const MAX_BODY_BYTES = 4 * MB;
/** A feature: a geometry may have a million positions (data/edit-input.ts). */
export const MAX_FEATURE_BODY_BYTES = 64 * MB;

/** "METHOD path under /api" of the routes with a limit of their own. */
const OWN_LIMIT = [
  /^POST \/sprite-sets\/[^/]+\/icons$/,
  /^POST \/fonts$/,
  /^PUT \/(layers|basemaps)\/[^/]+\/thumbnail$/,
  /^POST \/settings\/catalogue\/images\//,
  /^[A-Z]+ \/maps(\/|$)/,
  /^[A-Z]+ \/layers\/[^/]+\/styles(\/|$)/,
];
const FEATURE = /^[A-Z]+ \/layers\/[^/]+\/items(\/[^/]+)?$/;

type Kind = "own" | "feature" | "general";

export function bodyKind(method: string, path: string): Kind {
  const route = `${method} ${path.replace(/^\/api(?=\/)/, "")}`;
  if (OWN_LIMIT.some((own) => own.test(route))) return "own";
  return FEATURE.test(route) ? "feature" : "general";
}

const limitTo = (maxSize: number) =>
  bodyLimit({
    maxSize,
    onError: (c) =>
      c.json(
        errorJson(
          "body_too_large",
          `This is too large: ${APP_NAME} takes at most ${maxSize / MB} MB here. Send less at once.`,
        ),
        413,
      ),
  });

/** For every route, before anyone is known: a body sent in chunks is read up to the limit. */
export function generalBodyLimit(): MiddlewareHandler {
  const limit = limitTo(MAX_BODY_BYTES);
  return (c, next) => (bodyKind(c.req.method, c.req.path) === "general" ? limit(c, next) : next());
}

/** For a feature, after the guards: only someone who may be here can send this much. */
export function featureBodyLimit(): MiddlewareHandler {
  const limit = limitTo(MAX_FEATURE_BODY_BYTES);
  return (c, next) => (bodyKind(c.req.method, c.req.path) === "feature" ? limit(c, next) : next());
}
