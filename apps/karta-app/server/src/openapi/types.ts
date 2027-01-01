/**
 * Route descriptions for the OpenAPI documents of /api and /pub (D-108, D-109).
 * Each route file exports its descriptions next to its handlers, reusing the
 * zod schemas the handlers parse. src/openapi/document.ts turns them into
 * OpenAPI 3.1; src/openapi/coverage.test.ts checks them against the mounted
 * routes, so a route without a description, or a description without a
 * route, fails the build.
 */
import type { z } from "zod";

export type HttpMethod = "get" | "post" | "put" | "patch" | "delete";

/**
 * Who may call a route.
 * - `public`: anyone, no credentials.
 * - `user`: any signed-in user (session cookie).
 * - `publisher`: someone who may manage layers (D-169): a publisher or an admin.
 * - `manage`: whoever manages the layer in the path (D-169): an admin, or a
 *   publisher in a team with `manage` on it.
 * - `admin`: a signed-in admin.
 *   These four are what auth/requirements.ts says of the route (D-171); the
 *   coverage test compares them.
 * - `tile`: /ogc and /pub: a tile token, an API key's token or `?token=`, or
 *   none for public layers and maps.
 */
export type RouteAuth = "public" | "user" | "publisher" | "manage" | "admin" | "tile";

/**
 * Whether a route is promised (D-220). `experimental` (D-254): for everyone to try, and
 * may still change in any version.
 */
export type Stability = "stable" | "experimental" | "internal";

/** One response of a route. */
export interface ResponseDoc {
  description: string;
  /**
   * The JSON body; omit for no body, or for a non-JSON body (see contentType).
   * Write objects with `z.strictObject`, so the response tests catch a field
   * the description leaves out; the document does not show that strictness.
   */
  schema?: z.ZodType | undefined;
  /** For a non-JSON body: its media type, e.g. "image/webp" or "application/x-protobuf". */
  contentType?: string | undefined;
  /** Headers worth knowing, by name: their description. */
  headers?: Record<string, string> | undefined;
}

/** A route-specific error: the `error` code in the body, its status, and when it happens. */
export interface ErrorDoc {
  status:
    | 400
    | 401
    | 403
    | 404
    | 409
    | 410
    | 412
    | 413
    | 415
    | 422
    | 428
    | 429
    | 500
    | 502
    | 503
    | 504;
  code: string;
  when: string;
}

export interface RouteDoc {
  method: HttpMethod;
  /**
   * The path under the group's prefix, in Hono syntax as mounted, e.g.
   * "/api-keys/:id/revoke" for /api. The document writes `{id}`.
   */
  path: string;
  /** Unique within the document, camelCase, e.g. "revokeApiKey". */
  operationId: string;
  /** The section in the reference, e.g. "API keys". One of the group's TAGS. */
  tag: string;
  summary: string;
  /** Markdown. Say what it does and what it changes, in short plain sentences. */
  description?: string | undefined;
  auth: RouteAuth;
  /**
   * `stable`: promised to whoever writes against it (D-220, docs/api-stability.md);
   * CI refuses a breaking change that openapi/breaking.md doesn't name.
   * `internal`: serves the admin panel, and may change without notice (D-109).
   */
  stability: Stability;
  /** Path parameters: name → description. Every `:name` in the path must be here. */
  params?: Record<string, string> | undefined;
  /** The query, as the zod object the handler parses. */
  query?: z.ZodObject | undefined;
  /** The JSON body, as the zod schema the handler parses. */
  body?: z.ZodType | undefined;
  /** The body may be left out (an empty body is accepted). */
  bodyOptional?: boolean | undefined;
  /** The handler reads the query leniently and never answers `invalid_query`. */
  lenientQuery?: boolean | undefined;
  /** What an API key is refused on a route it may use (D-172): when `key_not_allowed` is the answer. */
  keyRefused?: string | undefined;
  /** For a non-JSON body (an upload part, an image): its media type and description. */
  rawBody?: { contentType: string; description: string } | undefined;
  /** Examples of the body, checked against `body` by the tests. Name → value. */
  bodyExamples?: Record<string, unknown> | undefined;
  /** The successful responses by status. Common errors are added from `auth` and `errors`. */
  responses: Partial<Record<200 | 201 | 202 | 204 | 302 | 304, ResponseDoc>>;
  /** This route's own error codes (D-109): part of the contract. */
  errors?: ErrorDoc[] | undefined;
  /**
   * The error body when it is not kartaCMS's `{error, message}`: better-auth's
   * routes answer `{code, message}`. The common errors are then left out too.
   */
  errorBody?: z.ZodType | undefined;
}

/** A group of routes: one OpenAPI document. */
export interface DocGroup {
  /** "/api" or "/pub". */
  prefix: "/api" | "/pub";
  title: string;
  description: string;
  /** The tags in display order, with a sentence each. */
  tags: { name: string; description: string }[];
  routes: RouteDoc[];
}
