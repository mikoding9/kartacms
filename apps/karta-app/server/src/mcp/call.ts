/**
 * How the MCP tools (D-245) reach the server: through the routes of /api, called as a
 * function in this process, never over the network. So a tool has the guard, the
 * checks, the limits, the errors and the audit log of the route, and no second
 * version of any of them.
 */
import { Hono } from "hono";
import type { AuthEnv } from "../auth/guard.js";
import { errorJson } from "../errors.js";
import { overloaded } from "../net/overload.js";
import { errorForLog } from "../reason.js";

/**
 * In the request's bindings, which only code in this process sets: no header or body
 * can. The audit log reads it.
 */
export interface McpBindings {
  karta_via?: "mcp";
}

/** An answer of /api that is an error, or a tool's own refusal. */
export class ToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
    /** Other fields of the answer, such as the layers concerned. */
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

type Method = "GET" | "POST" | "PUT" | "PATCH";
export type Query = Record<string, string | number | undefined>;

/** Calls a route of /api, by its path under /api, and gives its JSON; throws a ToolError. */
export type CallApi = <T>(
  method: Method,
  path: string,
  options?: { query?: Query; body?: unknown },
) => Promise<T>;

/** The routes under their prefix, as the guard's table knows them. */
export function innerApi(api: Hono<AuthEnv>, log: (message: string) => void): Hono {
  const app = new Hono();
  app.route("/api", api);
  app.onError((error, c) => {
    const busy = overloaded(c, error);
    if (busy) return c.json(errorJson(busy.code, busy.message), 503);
    log(`mcp: ${errorForLog(error)}`);
    return c.json(
      errorJson("internal_error", "Something went wrong on the server. Try again in a moment."),
      500,
    );
  });
  return app;
}

/** As the key of `authorization`, and only that: no cookie or other header goes along. */
export function apiCaller(app: Hono, authorization: string, bindings: object): CallApi {
  return async <T>(
    method: Method,
    path: string,
    { query = {}, body }: { query?: Query; body?: unknown } = {},
  ) => {
    const url = new URL(`http://karta.internal/api${path}`);
    for (const [name, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    const request = new Request(url, {
      method,
      headers: { authorization, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const via: McpBindings = { karta_via: "mcp" };
    const response = await app.fetch(request, { ...bindings, ...via });
    const text = await response.text();
    const json = text ? JSON.parse(text) : undefined;
    if (response.ok) return json as T;
    const { error, message, ...details } = json;
    throw new ToolError(error, message, details);
  };
}
