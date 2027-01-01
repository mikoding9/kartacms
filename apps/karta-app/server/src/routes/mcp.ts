import type { Context, MiddlewareHandler } from "hono";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import type { CatalogSnapshot } from "../catalog/cache.js";
import { errorJson } from "../errors.js";
import { apiCaller, innerApi } from "../mcp/call.js";
import type { RateLimiter } from "../net/rate-limit.js";
import type { RouteDoc } from "../openapi/types.js";

/**
 * Before anything is known of the caller. The specification has servers refuse a foreign
 * `Origin`, with or without a key; clients that aren't web pages send none. Without
 * sessions there is nothing to GET or DELETE, and older clients expect the 405.
 */
export function mcpGate(publicAppUrl: string): MiddlewareHandler {
  return async (c, next) => {
    const origin = c.req.header("origin");
    if (origin !== undefined && origin !== publicAppUrl) {
      return c.json(
        errorJson("cross_origin_request_refused", "Web pages of other sites can't use this."),
        403,
      );
    }
    if (c.req.method !== "POST") {
      c.header("Allow", "POST");
      return c.json(errorJson("method_not_allowed", "Send MCP messages with POST."), 405);
    }
    await next();
  };
}

export interface McpDeps {
  /** The routes that this one is part of: the tools call them. */
  api: Parameters<typeof innerApi>[0];
  publicAppUrl: string;
  catalog: { current(): Promise<CatalogSnapshot> } | undefined;
  /** How often one key may use a tool that changes something. */
  writes: RateLimiter | undefined;
  log: (message: string) => void;
}

/**
 * The MCP server (D-245), mounted after `keyGate` and before the session is looked at:
 * only an API key counts here, never a cookie, so no web page can use someone's session.
 */
export function mcpRoute(deps: McpDeps) {
  // Made with the first request: by then the routes are all there.
  let inner: ReturnType<typeof innerApi> | undefined;
  return async (c: Context<AuthEnv>): Promise<Response> => {
    const { user, key } = c.var;
    const authorization = c.req.header("authorization");
    if (!key || !authorization) {
      c.header("WWW-Authenticate", "Bearer");
      return c.json(
        errorJson("api_key_required", "Send an API key as `Authorization: Bearer karta_…`."),
        401,
      );
    }
    inner ??= innerApi(deps.api, deps.log);
    const { answerMcp } = await import("../mcp/server.js");
    return answerMcp(c.req.raw, {
      call: apiCaller(inner, authorization, c.env ?? {}),
      user,
      keyId: key.id,
      catalog: async () => {
        if (!deps.catalog) throw new Error("No catalog.");
        return deps.catalog.current();
      },
      publicAppUrl: deps.publicAppUrl,
      writes: deps.writes,
      log: deps.log,
    });
  };
}

export const mcpDocs: RouteDoc[] = [
  {
    method: "post",
    path: "/mcp",
    operationId: "mcp",
    tag: "Service",
    summary: "Tools for AI agents (MCP)",
    description:
      "The Model Context Protocol over Streamable HTTP, without sessions (D-245): an AI agent finds layers, makes styles and private maps, and checks them. It takes an API key only, never a session; the tools do what the key may do on the other routes, and none deletes anything, makes anything public or changes a public map. A client asks the server itself for the tools and their formats.",
    auth: "user",
    stability: "internal",
    body: z.looseObject({ jsonrpc: z.literal("2.0"), method: z.string() }).meta({
      description: "One JSON-RPC message of the protocol.",
    }),
    responses: {
      200: {
        description:
          "The JSON-RPC answer; for clients of older protocol versions as `text/event-stream`.",
        schema: z.looseObject({ jsonrpc: z.literal("2.0") }),
      },
      202: { description: "A notification was taken." },
    },
    errors: [
      { status: 401, code: "api_key_required", when: "No API key; a session doesn't count." },
      {
        status: 403,
        code: "cross_origin_request_refused",
        when: "The `Origin` is another site's.",
      },
    ],
  },
];
