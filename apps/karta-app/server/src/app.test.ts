import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type AppOptions, createApp } from "./app.js";
import type { CurrentUser } from "./auth/guard.js";
import { noBundledGlyphs, snapshotOf, unusedService } from "./testing/catalog.js";
import { createTileTokenService } from "./tiles/token.js";

const tokens = createTileTokenService({ secret: "t".repeat(40), ttlSeconds: 300 });

const ADMIN: CurrentUser = {
  id: "u1",
  email: "a@example.test",
  name: "A",
  roleId: "r1",
  roleName: "Admin",
  isAdmin: true,
};

/** App with a fake session: `x-test-user: admin|editor`, or none. */
function make(options: Omit<AppOptions, "api" | "pub" | "ogc">) {
  const unused = () => Promise.reject(new Error("not used in these tests"));
  return createApp({
    ...options,
    pub: {
      catalog: {
        listening: true,
        current: async () => snapshotOf(),
      },
      tokens,
      basemapStyles: { get: async () => undefined },
      ogcBaseUrl: "http://localhost:5173/ogc",
      pubBaseUrl: "http://localhost:5173/pub",
      glyphs: noBundledGlyphs,
      storage: { get: unused, presignGet: unused },
    },
    ogc: {
      catalog: {
        layerBySlug: async () => undefined,
        current: async () => snapshotOf(),
      },
      tiles: { tile: unused },
      tokens,
      baseUrl: "http://localhost:5173/ogc",
      pubBaseUrl: "http://localhost:5173/pub",
      bundledFonts: [],
    },
    api: {
      registry: {
        listSources: unused,
        registerTable: unused,
        list: unused,
        get: unused,
        update: unused,
        remove: unused,
        refresh: unused,
        cacheStats: unused,
        emptyCache: unused,
        publish: unused,
        builds: unused,
        rasterBuilds: unused,
        reprocess: unused,
        files: unused,
      },
      uploads: {
        settings: () => {
          throw new Error("not used in these tests");
        },
        create: unused,
        signParts: unused,
        complete: unused,
        abort: unused,
        list: unused,
        get: unused,
      },
      jobs: {
        record: unused,
        enqueue: unused,
        start: unused,
        list: unused,
        get: unused,
        retry: unused,
        cancel: unused,
      },
      authHandler: async () => new Response("auth", { status: 200 }),
      resolveUser: async (h) => {
        const who = h.get("x-test-user");
        if (who === "admin") return ADMIN;
        if (who === "editor") return { ...ADMIN, roleName: "Viewer", isAdmin: false };
        return null;
      },
      publicAppUrl: "http://localhost:5173",
      tokens,
      styles: unusedService(),
      spriteSets: unusedService(),
      fonts: unusedService(),
      maps: unusedService(),
      basemaps: unusedService(),
      apiKeys: unusedService(),
      users: unusedService(),
      roles: unusedService(),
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
    expect(await res.json()).toEqual({
      error: "not_served_by_this_replica",
      message: "This replica does not serve /pub.",
    });
  });

  it("answers unknown /api and /pub paths with route_not_found and a message (D-111)", async () => {
    const app = make({ serverRole: "all" });
    for (const prefix of ["/api", "/pub"]) {
      const res = await app.request(`${prefix}/no-such-route`, {
        headers: { "x-test-user": "admin" },
      });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({
        error: "route_not_found",
        message: `No such route under ${prefix}.`,
      });
    }
    // Without a session, /api answers 401 first, with a message too.
    const anonymous = await app.request("/api/no-such-route");
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toEqual({
      error: "unauthenticated",
      message: "Sign in first: no valid session.",
    });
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
  mkdirSync(join(dist, "assets"));
  writeFileSync(join(dist, "assets", "index-Ab12.js"), "console.log(2)");
  const app = make({ serverRole: "all", webDist: dist });

  it("serves files and falls back to index.html for client routes", async () => {
    expect(await (await app.request("/app.js")).text()).toBe("console.log(1)");
    for (const path of ["/", "/layers", "/layers/9b1a27d-9c4e-486f"]) {
      const res = await app.request(path);
      expect(await res.text(), path).toContain("<title>kartaCMS</title>");
      expect(res.headers.get("cache-control"), path).toBe("no-cache");
    }
  });

  it("caches hashed assets for good, and everything else is revalidated", async () => {
    const asset = await app.request("/assets/index-Ab12.js");
    expect(await asset.text()).toBe("console.log(2)");
    expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect((await app.request("/app.js")).headers.get("cache-control")).toBe("no-cache");
  });

  it("answers a missing file with 404, never with index.html", async () => {
    for (const path of ["/assets/index-Gone.js", "/favicon.ico", "/layers/x.png"]) {
      const res = await app.request(path);
      expect(res.status, path).toBe(404);
      expect(await res.text(), path).not.toContain("<title>");
    }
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

describe("createApp: the shared map viewer (D-073)", () => {
  const dist = mkdtempSync(join(tmpdir(), "karta-web-"));
  writeFileSync(join(dist, "index.html"), "<!doctype html><title>kartaCMS</title>");
  writeFileSync(join(dist, "viewer.html"), "<!doctype html><title>Viewer</title>");
  mkdirSync(join(dist, "assets"));
  writeFileSync(join(dist, "assets", "viewer-Cd34.js"), "console.log(3)");
  const app = make({ serverRole: "all", webDist: dist });
  const ADMIN_HEADERS = { csp: "frame-ancestors 'none'", xfo: "DENY" };

  it("serves viewer.html for /m/<slug>, revalidated, and framable by any site", async () => {
    for (const path of ["/m/city", "/m/city/", "/m/city-map-2"]) {
      const res = await app.request(path);
      expect(res.status, path).toBe(200);
      expect(await res.text(), path).toContain("<title>Viewer</title>");
      expect(res.headers.get("cache-control"), path).toBe("no-cache");
      expect(res.headers.get("content-security-policy"), path).toBe("frame-ancestors *");
      expect(res.headers.get("x-frame-options"), path).toBeNull();
    }
  });

  it("answers /m and /m/ with the viewer's not-available page and a 404", async () => {
    for (const path of ["/m", "/m/"]) {
      const res = await app.request(path);
      expect(res.status, path).toBe(404);
      expect(await res.text(), path).toContain("<title>Viewer</title>");
    }
  });

  it("answers a missing file under /m/ with 404, never HTML", async () => {
    const res = await app.request("/m/city/app.js");
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("<title>");
  });

  it("keeps the admin SPA out of frames", async () => {
    for (const path of ["/", "/maps", "/maps/x/edit", "/index.html", "/mx"]) {
      const res = await app.request(path);
      expect(await res.text(), path).toContain("<title>kartaCMS</title>");
      expect(res.headers.get("content-security-policy"), path).toBe(ADMIN_HEADERS.csp);
      expect(res.headers.get("x-frame-options"), path).toBe(ADMIN_HEADERS.xfo);
    }
    const viewerByName = await app.request("/viewer.html");
    expect(viewerByName.headers.get("content-security-policy")).toBe("frame-ancestors *");
    const asset = await app.request("/assets/viewer-Cd34.js");
    expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(asset.headers.get("content-security-policy")).toBeNull();
  });

  it("answers /m/* with 404 text when the viewer is not built", async () => {
    const adminOnly = mkdtempSync(join(tmpdir(), "karta-web-"));
    writeFileSync(join(adminOnly, "index.html"), "<!doctype html><title>kartaCMS</title>");
    const res = await make({ serverRole: "all", webDist: adminOnly }).request("/m/city");
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("The map viewer is not built here.");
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

describe("createApp: tile-token exchange (D-044)", () => {
  const app = make({ serverRole: "all" });
  const exchange = (who: string | undefined) =>
    app.request("/api/tile-tokens", {
      method: "POST",
      headers: { origin: "http://localhost:5173", ...(who ? { "x-test-user": who } : {}) },
    });

  it("is open to any signed-in user, not only admins", async () => {
    const res = await exchange("editor");
    expect(res.status).toBe(200);
    const { token } = (await res.json()) as { token: string };
    const verified = await tokens.verify(token);
    expect(verified.ok && verified.caller.kind === "token" && verified.caller.claims.admin).toBe(
      false,
    );
  });

  it("still needs a session, and other changes still need an admin", async () => {
    expect((await exchange(undefined)).status).toBe(401);
    const other = await app.request("/api/layers", {
      method: "POST",
      headers: { origin: "http://localhost:5173", "x-test-user": "editor" },
    });
    expect(other.status).toBe(403);
  });

  it("is not served under /ogc or reachable without the api role", async () => {
    const tilesOnly = make({ serverRole: "tiles" });
    expect((await tilesOnly.request("/api/tile-tokens", { method: "POST" })).status).toBe(404);
  });
});

describe("createApp: /ogc mounted, both landing forms", () => {
  const app = make({ serverRole: "tiles" });
  it.each(["/ogc", "/ogc/"])("answers %s", async (path) => {
    const res = await app.request(path, { headers: { accept: "application/json" } });
    expect(res.status).toBe(200);
  });
});
