import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type AppOptions, createApp } from "./app.js";
import type { CurrentUser } from "./auth/guard.js";

const ADMIN: CurrentUser = {
  id: "u1",
  email: "a@example.test",
  name: "A",
  roleId: "r1",
  roleName: "Admin",
  isAdmin: true,
};

/** App with a fake session: `x-test-user: admin|editor`, or none. */
function make(options: Omit<AppOptions, "api" | "catalog">) {
  const unused = () => Promise.reject(new Error("not used in these tests"));
  return createApp({
    ...options,
    catalog: { listening: true },
    api: {
      registry: {
        listSources: unused,
        registerTable: unused,
        list: unused,
        get: unused,
        remove: unused,
        refresh: unused,
      },
      authHandler: async () => new Response("auth", { status: 200 }),
      resolveUser: async (h) => {
        const who = h.get("x-test-user");
        if (who === "admin") return ADMIN;
        if (who === "editor") return { ...ADMIN, roleName: "Editor", isAdmin: false };
        return null;
      },
      publicAppUrl: "http://localhost:5173",
    },
  });
}

const status = async (app: ReturnType<typeof createApp>, path: string) =>
  (await app.request(path)).status;

describe("createApp: role flag (D-053)", () => {
  it("serves everything with role all", async () => {
    const app = make({ serverRole: "all" });
    expect(await status(app, "/api/health")).toBe(200);
    expect(await status(app, "/pub/health")).toBe(200);
  });

  it("serves only /api and the SPA with role api", async () => {
    const app = make({ serverRole: "api" });
    expect(await status(app, "/api/health")).toBe(200);
    const res = await app.request("/pub/health");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_served_by_this_replica" });
  });

  it("serves only /ogc and /pub with role tiles, and no SPA", async () => {
    const app = make({ serverRole: "tiles" });
    expect(await status(app, "/pub/health")).toBe(200);
    expect(await status(app, "/api/health")).toBe(404);
    expect(await status(app, "/maps")).toBe(404);
  });
});

describe("createApp: SPA fallback, mounted last", () => {
  const dist = mkdtempSync(join(tmpdir(), "karta-web-"));
  writeFileSync(join(dist, "index.html"), "<!doctype html><title>kartaCMS</title>");
  writeFileSync(join(dist, "app.js"), "console.log(1)");
  const app = make({ serverRole: "all", webDist: dist });

  it("serves files and falls back to index.html for client routes", async () => {
    expect(await (await app.request("/app.js")).text()).toBe("console.log(1)");
    expect(await (await app.request("/layers/abc")).text()).toContain("<title>kartaCMS</title>");
  });

  it("never answers an unknown API path with the SPA", async () => {
    for (const path of ["/api/nope", "/ogc/nope", "/pub/nope", "/api"]) {
      const res = await app.request(path);
      // /api answers 401 to anonymous callers before routing; never the SPA's 200.
      expect([401, 404], path).toContain(res.status);
      expect(res.headers.get("content-type"), path).toContain("application/json");
    }
  });

  it("answers 404 when the SPA is not built", async () => {
    expect(await status(make({ serverRole: "all" }), "/layers")).toBe(404);
  });
});

describe("createApp: /api guards (D-045)", () => {
  const app = make({ serverRole: "all" });
  const as = (who: string | undefined, method = "GET", origin?: string) =>
    app.request("/api/me", {
      method,
      headers: { ...(who ? { "x-test-user": who } : {}), ...(origin ? { origin } : {}) },
    });

  it("leaves health and the auth endpoints open", async () => {
    expect((await app.request("/api/health")).status).toBe(200);
    expect(await (await app.request("/api/auth/get-session")).text()).toBe("auth");
  });

  it("needs a session for everything else", async () => {
    expect((await as(undefined)).status).toBe(401);
    expect((await as("editor")).status).toBe(200);
  });

  it("needs an admin for any change, and the app's own origin", async () => {
    expect((await as("editor", "POST")).status).toBe(403);
    expect((await as("admin", "POST")).status).toBe(404); // allowed; no such route
    expect((await as("admin", "DELETE", "http://localhost:5173")).status).toBe(404);
    expect((await as("admin", "POST", "http://elsewhere.test")).status).toBe(403);
  });
});
