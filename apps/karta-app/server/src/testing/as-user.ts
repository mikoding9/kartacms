/**
 * For tests: route groups of /api mounted behind a fixed user, as the session
 * guard would set it, so their real responses can be checked against the
 * OpenAPI descriptions (D-109) without better-auth.
 */
import { Hono } from "hono";
import type { AuthEnv, CurrentUser } from "../auth/guard.js";

export interface RouteAnswer {
  status: number;
  /** The JSON body; undefined when there is none. */
  body: unknown;
  headers: Headers;
}

/** Calls the routes as `user`; the paths are those under /api. */
export function asUser(user: CurrentUser, ...groups: Hono<AuthEnv>[]) {
  const app = new Hono<AuthEnv>();
  app.use("*", async (c, next) => {
    c.set("user", user);
    await next();
  });
  for (const group of groups) app.route("/", group);
  return async (path: string, method = "GET", body?: unknown): Promise<RouteAnswer> => {
    const res = await app.request(path, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return {
      status: res.status,
      body: text === "" ? undefined : JSON.parse(text),
      headers: res.headers,
    };
  };
}

/** A user for tests; pass `id` and `roleId` of real rows where a foreign key needs them. */
export function testUser(fields: Partial<CurrentUser> & Pick<CurrentUser, "id">): CurrentUser {
  return {
    email: "ada@example.test",
    name: "Ada",
    roleId: "00000000-0000-4000-8000-000000000000",
    roleName: "Admin",
    isAdmin: true,
    ...fields,
  };
}
