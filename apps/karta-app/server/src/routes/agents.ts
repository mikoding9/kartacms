import { Hono } from "hono";
import { z } from "zod";
import { agentDocument } from "../agents/document.js";
import { agentGuide } from "../agents/guide.js";
import type { AuthEnv } from "../auth/guard.js";
import type { RouteDoc } from "../openapi/types.js";

/** As robots.txt: they change with a release only. */
const CACHE = { "Cache-Control": "public, max-age=300" };

/**
 * What `/llms.txt` leads an AI agent to (D-244): the guide and the short API description.
 * Without a session or a key, and the same for everyone.
 */
export function agentRoutes(publicAppUrl: string): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.get("/agents/guide.md", (c) =>
    c.body(agentGuide(), 200, { ...CACHE, "Content-Type": "text/markdown; charset=utf-8" }),
  );
  routes.get("/agents/openapi.json", (c) => c.json(agentDocument(publicAppUrl), 200, CACHE));
  return routes;
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

export const agentDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/agents/guide.md",
    operationId: "getAgentGuide",
    tag: "Service",
    summary: "The guide for AI agents",
    description:
      "How to make a good map through this API, with examples that run on the sample data (D-244). `/llms.txt` leads to it.",
    auth: "public",
    stability: "stable",
    responses: { 200: { description: "Markdown.", contentType: "text/markdown" } },
  },
  {
    method: "get",
    path: "/agents/openapi.json",
    operationId: "getAgentOpenApi",
    tag: "Service",
    summary: "The short API description for AI agents",
    description:
      "Only the calls that make a map, on `/api` and `/pub`, small enough to read whole (D-244).",
    auth: "public",
    stability: "stable",
    responses: {
      200: { description: "An OpenAPI 3.1 document.", schema: z.record(z.string(), z.unknown()) },
    },
  },
];
