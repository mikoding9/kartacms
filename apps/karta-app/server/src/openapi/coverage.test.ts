/**
 * The descriptions match the mounted routes (D-109): every /api and /pub route
 * has one, and every description has a route. Also checks each description's
 * own rules (path params, unique operation ids, known tags, examples).
 */
import type { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { REQUIREMENTS, type Requirement, requirementFor } from "../auth/requirements.js";
import { type ApiDeps, apiRoutes } from "../routes/api.js";
import { type PubDeps, pubRoutes } from "../routes/pub.js";
import { buildDocument, clashes, pathParams } from "./document.js";
import { API_GROUP, PUB_GROUP } from "./groups.js";
import type { DocGroup, RouteAuth } from "./types.js";

/** A stand-in for any dependency: every property and call gives another stand-in. */
function stub(): unknown {
  const fn = () => stub();
  return new Proxy(fn, {
    get: (_target, key) => (key === "then" ? undefined : stub()),
    apply: () => stub(),
  });
}

/** Routes that are mounted but described elsewhere, or not at all, on purpose. */
const UNDESCRIBED: Record<string, string> = {
  // better-auth's own routes: only sign-in, sign-out and get-session are described (D-109).
  "GET /api/auth/*": "better-auth",
  "POST /api/auth/*": "better-auth",
};

/** Described, but mounted beside the groups, in app.ts (D-183). */
const ELSEWHERE = new Set(["GET /api/metrics"]);

/** "METHOD /prefix/path" for every handler mounted in a group (middleware excluded). */
function mounted(prefix: string, routes: Hono): Set<string> {
  const out = new Set<string>();
  for (const route of routes.routes) {
    if (route.method === "ALL") continue; // `use` middleware
    if (route.method === "HEAD") continue; // HEAD follows GET where a route allows it
    // A handler registered by `use` shows as ALL; a route as its method.
    out.add(`${route.method} ${prefix}${route.path === "/" ? "" : route.path}`);
  }
  return out;
}

function described(group: DocGroup): Set<string> {
  return new Set(group.routes.map((r) => `${r.method.toUpperCase()} ${group.prefix}${r.path}`));
}

const groups: [DocGroup, Hono][] = [
  [API_GROUP, apiRoutes(stub() as ApiDeps) as unknown as Hono],
  [PUB_GROUP, pubRoutes(stub() as PubDeps) as unknown as Hono],
];

describe.each(groups)("$prefix", (group, routes) => {
  // Middleware for a path (`use`) can register the same path twice; only handlers count.
  const have = mounted(group.prefix, routes);
  const want = described(group);
  const mountedSorted = [...have].sort();

  it("describes every mounted route", () => {
    const missing = mountedSorted.filter((r) => !want.has(r) && !(r in UNDESCRIBED));
    expect(missing).toEqual([]);
  });

  it("has a route for every description", () => {
    // A description under a mounted wildcard (better-auth's /api/auth/*) counts as mounted.
    const wildcards = mountedSorted.filter((r) => r.endsWith("/*")).map((r) => r.slice(0, -1));
    const served = (r: string) =>
      have.has(r) || ELSEWHERE.has(r) || wildcards.some((w) => r.startsWith(w));
    const stale = [...want].filter((r) => !served(r)).sort();
    expect(stale).toEqual([]);
  });

  it("names every path parameter, with unique operation ids and known tags", () => {
    const ids = new Set<string>();
    const tags = new Set(group.tags.map((t) => t.name));
    for (const route of group.routes) {
      expect(ids.has(route.operationId), route.operationId).toBe(false);
      ids.add(route.operationId);
      expect(tags.has(route.tag), `${route.operationId}: tag ${route.tag}`).toBe(true);
      for (const name of pathParams(route.path)) {
        expect(route.params?.[name ?? ""], `${route.operationId}: :${name}`).toBeTruthy();
      }
    }
  });

  it("has examples that match the body", () => {
    for (const route of group.routes) {
      for (const [name, value] of Object.entries(route.bodyExamples ?? {})) {
        const parsed = route.body?.safeParse(value);
        expect(parsed?.success, `${route.operationId}: ${name}`).toBe(true);
      }
    }
  });

  it("builds without schema clashes", () => {
    buildDocument(group, { version: "0.0.0-test", publicAppUrl: "http://localhost:5173" });
    expect([...clashes]).toEqual([]);
  });
});

/** What a description says of who may call the route, from the guard's table. */
function authOf(requirement: Requirement): RouteAuth {
  if (requirement.need !== "ability") return requirement.need;
  // The only ability with a word of its own in the documents.
  expect(requirement.ability).toBe("manage_layers");
  return "publisher";
}

describe("/api auth (D-171)", () => {
  const session = API_GROUP.routes.filter(
    (r) => r.auth !== "public" && !r.path.startsWith("/auth/"), // better-auth: before the guard
  );

  it("describes each route with what the guard's table asks for", () => {
    for (const route of session) {
      const path = `/api${route.path.replace(/:([A-Za-z0-9_]+)/g, "x")}`;
      const found = requirementFor(route.method.toUpperCase(), path);
      expect(found, `${route.operationId} is missing from REQUIREMENTS`).toBeDefined();
      if (found) expect(route.auth, route.operationId).toBe(authOf(found.requirement));
    }
  });

  it("has a described route for every row of the table", () => {
    const have = new Set(session.map((r) => `${r.method.toUpperCase()} ${r.path}`));
    expect(REQUIREMENTS.map(([m, p]) => `${m} ${p}`).filter((r) => !have.has(r))).toEqual([]);
    expect(new Set(REQUIREMENTS.map(([m, p]) => `${m} ${p}`)).size).toBe(REQUIREMENTS.length);
  });

  it("judges each path by its own row, never by an earlier one", () => {
    for (const [method, path, requirement] of REQUIREMENTS) {
      const asked = `/api${path.replace(/:([A-Za-z0-9_]+)/g, "x")}`;
      expect(requirementFor(method, asked)?.requirement, `${method} ${path}`).toBe(requirement);
    }
  });
});
