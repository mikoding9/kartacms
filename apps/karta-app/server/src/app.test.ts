import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, brotliDecompressSync } from "node:zlib";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { DatabaseError } from "pg";
import { describe, expect, it, vi } from "vitest";
import { type AppOptions, createApp } from "./app.js";
import type { CurrentUser } from "./auth/guard.js";
import { CATALOGUE_DEFAULT } from "./catalogue/settings.js";
import { parseServerRoles } from "./config.js";
import { ApiError } from "./errors.js";
import { clientAddress } from "./net/client-address.js";
import { TooBusyError } from "./net/fair-queue.js";
import { createRateLimits } from "./net/rate-limit.js";
import type { ApiDeps } from "./routes/api.js";
import { noBundledGlyphs, snapshotOf, unusedService } from "./testing/catalog.js";
import { expectDocumented } from "./testing/openapi.js";
import { createTileTokenService } from "./tiles/token.js";
import type { Delivery, UserService } from "./users/service.js";

const tokens = createTileTokenService({ secret: "t".repeat(40), ttlSeconds: 300 });

const ADMIN: CurrentUser = {
  id: "u1",
  email: "a@example.test",
  name: "A",
  role: "admin",
  isAdmin: true,
  teams: [],
};

/** App with a fake session: `x-test-user: admin|editor`, or none. */
function make(
  options: Omit<AppOptions, "api" | "pub" | "ogc">,
  api: Partial<ApiDeps> = {},
  /** The catalog of /pub and /ogc. */
  current: () => Promise<ReturnType<typeof snapshotOf>> = async () => snapshotOf(),
) {
  const unused = () => Promise.reject(new Error("not used in these tests"));
  return createApp({
    ...options,
    pub: {
      catalog: {
        listening: true,
        current,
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
        current,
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
        registerTableChecked: unused,
        list: unused,
        get: unused,
        update: unused,
        setListed: unused,
        remove: unused,
        refresh: unused,
        rebuildFailed: unused,
        cacheStats: unused,
        emptyCache: unused,
        publish: unused,
        builds: unused,
        rasterBuilds: unused,
        editStates: unused,
        tableSizes: unused,
        rowRuled: unused,
        made: unused,
        reprocess: unused,
        files: unused,
      },
      uploads: {
        settings: () => {
          throw new Error("not used in these tests");
        },
        create: unused,
        createZip: unused,
        completeZip: unused,
        dropZip: unused,
        signParts: unused,
        complete: unused,
        abort: unused,
        abortAbandoned: unused,
        receive: unused,
        storeSample: unused,
        recordReplace: unused,
        discard: unused,
        tidyScheduled: unused,
        deleteLeftScheduled: unused,
        deleteReplaced: unused,
        deleteUnused: unused,
        delete: unused,
        checkUnused: unused,
        deleteLateFiles: unused,
        tryDelete: unused,
        list: unused,
        get: unused,
      },
      jobs: {
        record: unused,
        refuseMoreLoads: unused,
        enqueue: unused,
        start: unused,
        list: unused,
        get: unused,
        retry: unused,
        cancel: unused,
        failLost: unused,
        deleteOld: unused,
        layersOf: unused,
      },
      authHandler: async () => new Response("auth", { status: 200 }),
      resolveUser: async (h) => {
        const who = h.get("x-test-user");
        if (who === "admin") return ADMIN;
        if (who === "editor") return { ...ADMIN, role: "viewer", isAdmin: false };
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
      teams: unusedService(),
      ...api,
    },
  });
}

const status = async (app: ReturnType<typeof createApp>, path: string) =>
  (await app.request(path)).status;

describe("createApp: role flag (D-053)", () => {
  it("serves everything with role all", async () => {
    const app = make({ serverRole: parseServerRoles("all") });
    expect(await status(app, "/api/health")).toBe(200);
    expect(await status(app, "/pub/health")).toBe(200);
  });

  it("serves only /api and the SPA with role api", async () => {
    const app = make({ serverRole: parseServerRoles("api") });
    expect(await status(app, "/api/health")).toBe(200);
    const res = await app.request("/pub/health");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: "not_served_by_this_replica",
      message: "This replica does not serve /pub.",
    });
  });

  it("answers unknown /api and /pub paths with route_not_found and a message (D-111)", async () => {
    const app = make({ serverRole: parseServerRoles("all") });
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
      message: "You are not signed in. Sign in again.",
    });
  });

  it("serves only /ogc and /pub with role tiles, and no SPA", async () => {
    const app = make({ serverRole: parseServerRoles("tiles") });
    expect(await status(app, "/pub/health")).toBe(200);
    expect(await status(app, "/api/health")).toBe(404);
    expect(await status(app, "/maps")).toBe(404);
  });
});

describe("createApp: unexpected errors", () => {
  const broken = () => {
    throw new Error("connect postgres://karta:secret@10.0.0.5/karta");
  };
  const answer = {
    error: "internal_error",
    message:
      "Something went wrong on the server. Try again in a moment. If it goes on, ask whoever runs this server to look in its log.",
  };

  it.each([
    // In a route group with an error handler of its own, and outside one.
    ["/api/users", { users: { list: broken } as never }],
    ["/api/maps", { resolveUser: broken as never }],
  ])("answers JSON on %s, logs the error and says nothing of it", async (path, api) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const app = make({ serverRole: parseServerRoles("all") }, api);
    const res = await app.request(path, { headers: { "x-test-user": "admin" } });
    expect(res.status).toBe(500);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res.json()).toEqual(answer);
    expect(logged).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/^\[karta-app\] Error: connect .*10\.0\.0\.5[^\n]*\n\s+at /),
    );
    logged.mockRestore();
  });

  it("does the same on /pub, and leaves /ogc its own shape", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const app = make({ serverRole: parseServerRoles("all") }, {}, () => {
      // Its message repeats the query and its values, which the log leaves out (D-223).
      throw new DrizzleQueryError("select $1", ["s3cr3t"], new Error("no such column"));
    });
    const pub = await app.request("/pub/maps/parks/style.json");
    expect(pub.status).toBe(500);
    expect(await pub.json()).toEqual(answer);
    const ogc = await app.request("/ogc/collections");
    expect(ogc.status).toBe(500);
    expect(await ogc.json()).toEqual({ code: "ServerError", description: expect.any(String) });
    expect(logged).toHaveBeenCalledTimes(2);
    for (const [line, ...rest] of logged.mock.calls) {
      expect(line).toMatch(/^\[karta-app\] Error: no such column\n/);
      expect([line, ...rest].join()).not.toMatch(/s3cr3t|select/);
    }
    logged.mockRestore();
  });
});

describe("createApp: what fails before a request reaches its routes", () => {
  const failing = (error: Error) =>
    make({
      serverRole: parseServerRoles("all"),
      clientAddress: () => {
        throw error;
      },
    });

  it("answers /ogc in OGC's shape, as its routes do, and says nothing of the error", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const app = failing(new Error("connect postgres://karta:secret@10.0.0.5/karta"));
    for (const path of ["/ogc", "/ogc/collections", "/ogc/no-such-route"]) {
      const res = await app.request(path);
      expect(res.status).toBe(500);
      expect(res.headers.get("content-type")).toMatch(/^application\/json/);
      expect(await res.json()).toEqual({
        code: "ServerError",
        description: "The server failed to answer the request.",
      });
    }
    expect(logged).toHaveBeenCalledTimes(3);
    expect(logged.mock.calls[0]?.[0]).toMatch(/^\[karta-app\] Error: connect /);
    // The other prefixes keep their shape, and a page stays plain text.
    expect(await (await app.request("/pub/health")).json()).toMatchObject({
      error: "internal_error",
    });
    expect(await (await app.request("/maps")).text()).toBe("Internal Server Error");
    logged.mockRestore();
  });

  it("answers /ogc 503 in OGC's shape when the server is busy", async () => {
    const res = await failing(new TooBusyError()).request("/ogc/collections");
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBeTruthy();
    expect(await res.json()).toEqual({ code: "ServerBusy", description: expect.any(String) });
  });
});

describe("createApp: the body limit", () => {
  const MB = 1024 * 1024;
  const send = (path: string, method: string, bytes: number, who = "admin") =>
    make({ serverRole: parseServerRoles("all") }).request(path, {
      method,
      headers: { "x-test-user": who, "content-type": "application/json" },
      body: "x".repeat(bytes),
    });

  it.each([
    ["/api/teams", "POST"],
    ["/api/tile-tokens", "POST"],
    ["/api/layers/l1", "PATCH"],
    ["/api/uploads", "POST"],
  ])("refuses a large body on %s", async (path, method) => {
    const res = await send(path, method, 4 * MB + 1);
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      error: "body_too_large",
      message: "This is too large: Karta takes at most 4 MB here. Send less at once.",
    });
  });

  it("refuses one sent in chunks, without a length", async () => {
    const chunk = new Uint8Array(MB);
    let left = 6;
    const body = new ReadableStream({
      pull: (to) => (left-- > 0 ? to.enqueue(chunk) : to.close()),
    });
    const app = make({ serverRole: parseServerRoles("all") });
    const res = await app.request("/api/teams", {
      method: "POST",
      headers: { "x-test-user": "admin" },
      body,
      duplex: "half",
    } as RequestInit);
    expect(res.status).toBe(413);
  });

  it("leaves a body within the limit to the route", async () => {
    expect((await send("/api/teams", "POST", 4 * MB)).status).toBe(400);
  });

  it("asks who it is before it takes a large feature", async () => {
    const path = "/api/layers/l1/items";
    expect((await send(path, "POST", 5 * MB, "nobody")).status).toBe(401);
    expect((await send(path, "POST", 5 * MB)).status).not.toBe(413);
    expect((await send(path, "POST", 64 * MB + 1)).status).toBe(413);
  });

  it.each([
    ["/api/maps", "POST", "body_too_large", /1 MB/],
    ["/api/layers/l1/styles", "POST", "body_too_large", /2 MB/],
    ["/api/maps/m1/thumbnail", "PUT", "file_too_large", /./],
    ["/api/maps/m1/images", "POST", "file_too_large", /2 MB/],
    ["/api/settings/catalogue/images/logo", "POST", "file_too_large", /./],
    ["/api/fonts", "POST", "file_too_large", /font/],
    ["/api/sprite-sets/s1/icons", "POST", "file_too_large", /icons/],
  ])("leaves %s its own limit", async (path, method, error, message) => {
    const res = await send(path, method, 40 * MB);
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error, message: expect.stringMatching(message) });
  });
});

describe("createApp: what AI agents ask for (D-244)", () => {
  const paths = ["/llms.txt", "/api/agents/guide.md", "/api/agents/openapi.json"];

  it("is there without a sign-in or a built SPA, where the panel is served", async () => {
    const app = make({ serverRole: parseServerRoles("api") });
    for (const path of paths) expect(await status(app, path), path).toBe(200);
    const text = await (await app.request("/llms.txt")).text();
    expect(text).toContain("http://localhost:5173/api/agents/guide.md");
  });

  it("is not there on a replica without the api role", async () => {
    const app = make({ serverRole: parseServerRoles("tiles") });
    for (const path of paths) expect(await status(app, path), path).toBe(404);
  });
});

describe("createApp: the background role (D-185)", () => {
  it("answers only health, also beside tiles", async () => {
    const app = make({ serverRole: parseServerRoles("background"), webDist: "/nowhere" });
    expect(await status(app, "/api/health")).toBe(200);
    for (const path of [
      "/",
      "/layers",
      "/robots.txt",
      "/api",
      "/api/layers",
      "/ogc",
      "/pub/health",
    ]) {
      const res = await app.request(path);
      expect(res.status, path).toBe(404);
      // /ogc answers in the standard's own shape (D-220).
      const body = (await res.json()) as { error?: string; code?: string };
      expect(path.startsWith("/ogc") ? body.code : body.error, path).toBe(
        "not_served_by_this_replica",
      );
    }
    const withTiles = make({ serverRole: parseServerRoles("background,tiles") });
    expect(await status(withTiles, "/api/health")).toBe(200);
    expect(await status(withTiles, "/pub/health")).toBe(200);
    expect(await status(withTiles, "/api/layers")).toBe(404);
  });

  it("changes nothing for replicas that answer requests", async () => {
    const app = make({ serverRole: parseServerRoles("api,tiles") });
    expect(await status(app, "/api/health")).toBe(200);
    expect(await status(app, "/pub/health")).toBe(200);
    expect(await status(app, "/api/layers")).toBe(401);
  });
});

describe("createApp: metrics (D-183)", () => {
  const metrics = {
    middleware: async (_: unknown, next: () => Promise<void>) => next(),
    handler: async () => new Response("numbers"),
  } as AppOptions["metrics"];

  it("are there in every role, without a session, and only when set up", async () => {
    for (const role of ["all", "api", "tiles", "background"]) {
      const app = make({ serverRole: parseServerRoles(role), metrics });
      expect(await status(app, "/api/metrics"), role).toBe(200);
    }
    expect(await status(make({ serverRole: parseServerRoles("all") }), "/api/metrics")).toBe(401);
    const none = await make({ serverRole: parseServerRoles("all") }).request("/api/metrics", {
      headers: { "x-test-user": "admin" },
    });
    expect(none.status).toBe(404);
    expect(await status(make({ serverRole: parseServerRoles("tiles") }), "/api/metrics")).toBe(404);
  });
});

describe("createApp: SPA fallback, mounted last", () => {
  const dist = mkdtempSync(join(tmpdir(), "karta-web-"));
  writeFileSync(join(dist, "index.html"), "<!doctype html><title>kartaCMS</title>");
  writeFileSync(join(dist, "app.js"), "console.log(1)");
  mkdirSync(join(dist, "assets"));
  writeFileSync(join(dist, "assets", "index-Ab12.js"), "console.log(2)");
  const app = make({ serverRole: parseServerRoles("all"), webDist: dist });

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

  it("sends an asset's Brotli copy to who takes it, as the same kind of file", async () => {
    const copy = brotliCompressSync("console.log(2)");
    writeFileSync(join(dist, "assets", "index-Ab12.js.br"), copy);
    const res = await app.request("/assets/index-Ab12.js", {
      headers: { "Accept-Encoding": "gzip, deflate, br, zstd" },
    });
    expect(res.headers.get("content-encoding")).toBe("br");
    expect(res.headers.get("content-type")).toContain("text/javascript");
    expect(res.headers.get("vary")).toContain("Accept-Encoding");
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(brotliDecompressSync(Buffer.from(await res.arrayBuffer())).toString()).toBe(
      "console.log(2)",
    );
    const plain = await app.request("/assets/index-Ab12.js");
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(await plain.text()).toBe("console.log(2)");
  });

  it("lets no answer be taken for a script that it isn't (D-182)", async () => {
    for (const path of ["/", "/app.js", "/api/health", "/api/none", "/pub/health", "/ogc/none"]) {
      const res = await app.request(path);
      expect(res.headers.get("x-content-type-options"), path).toBe("nosniff");
    }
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
    expect(await status(make({ serverRole: parseServerRoles("all") }), "/layers")).toBe(404);
  });
});

describe("createApp: the shared map viewer (D-073)", () => {
  const dist = mkdtempSync(join(tmpdir(), "karta-web-"));
  writeFileSync(join(dist, "index.html"), "<!doctype html><title>kartaCMS</title>");
  writeFileSync(join(dist, "viewer.html"), "<!doctype html><title>Viewer</title>");
  mkdirSync(join(dist, "assets"));
  writeFileSync(join(dist, "assets", "viewer-Cd34.js"), "console.log(3)");
  const app = make({ serverRole: parseServerRoles("all"), webDist: dist });
  const ADMIN_HEADERS = { csp: "frame-ancestors 'none'", xfo: "DENY" };

  it("serves viewer.html for /m/<slug>, revalidated, and framable by any site", async () => {
    for (const path of ["/m/city", "/m/city/", "/m/city-map-2"]) {
      const res = await app.request(path);
      expect(res.status, path).toBe(200);
      expect(await res.text(), path).toContain("<title>Viewer</title>");
      expect(res.headers.get("cache-control"), path).toBe("no-cache");
      expect(res.headers.get("content-security-policy"), path).toContain("frame-ancestors *");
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
      expect(res.headers.get("content-security-policy"), path).toContain(ADMIN_HEADERS.csp);
      expect(res.headers.get("x-frame-options"), path).toBe(ADMIN_HEADERS.xfo);
    }
    const viewerByName = await app.request("/viewer.html");
    expect(viewerByName.headers.get("content-security-policy")).toContain("frame-ancestors *");
    const asset = await app.request("/assets/viewer-Cd34.js");
    expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(asset.headers.get("content-security-policy")).toBeNull();
  });

  it("gives other sites no address and no hold on the panel's window (D-223)", async () => {
    for (const path of ["/", "/maps", "/index.html", "/preview/x", "/m/city", "/viewer.html"]) {
      const { headers } = await app.request(path);
      expect(headers.get("referrer-policy"), path).toBe("strict-origin-when-cross-origin");
      // The viewer is for other sites, in frames and in windows that they open.
      expect(headers.get("cross-origin-opener-policy"), path).toBe(
        /^\/(m\/|viewer)/.test(path) ? null : "same-origin",
      );
    }
  });

  it("answers /m/* with 404 text when the viewer is not built", async () => {
    const adminOnly = mkdtempSync(join(tmpdir(), "karta-web-"));
    writeFileSync(join(adminOnly, "index.html"), "<!doctype html><title>kartaCMS</title>");
    const res = await make({ serverRole: parseServerRoles("all"), webDist: adminOnly }).request(
      "/m/city",
    );
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("The map viewer is not built here.");
  });
});

describe("createApp: the catalogue's pages and root files (D-124)", () => {
  const dist = mkdtempSync(join(tmpdir(), "karta-web-"));
  writeFileSync(join(dist, "index.html"), "<!doctype html><title>kartaCMS</title>");
  writeFileSync(
    join(dist, "viewer.html"),
    "<!doctype html><html><head>\n<title>Map</title>\n<!--karta:head-->\n</head><body></body></html>",
  );
  let enabled = false;
  const pages: AppOptions["pages"] = {
    publicAppUrl: "http://localhost:5173",
    settings: { catalogue: async () => ({ ...CATALOGUE_DEFAULT, enabled }) },
    catalogue: {
      mapPage: async (slug) =>
        slug === "city"
          ? {
              title: `<script>alert("x")</script>`,
              description: "Parks & 'rec'",
              thumbnailId: "t1",
              listed: true,
              background: null,
            }
          : undefined,
      layerPage: async (slug) =>
        slug === "trees" ? { title: "Trees", description: null, thumbnailId: null } : undefined,
      sitemap: async () => [
        { type: "layer", slug: "trees", updatedAt: "2026-12-01T00:00:00.000Z" },
        { type: "map", slug: "city", updatedAt: "2026-12-02T00:00:00.000Z" },
      ],
    },
  };
  const app = make({ serverRole: parseServerRoles("all"), webDist: dist, pages });

  it("serves viewer.html with escaped tags for a public map, noindex while off", async () => {
    enabled = false;
    const res = await app.request("/m/city");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<title>Map</title>");
    expect(html).not.toContain("karta:head");
    expect(html).toContain("<title>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;</title>");
    expect(html).toContain('content="Parks &amp; &#39;rec&#39;"');
    expect(html).toContain("http://localhost:5173/pub/thumbnails/t1");
    expect(html).toContain('<meta name="robots" content="noindex" />');
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors *");
  });

  it("answers /explore pages with viewer.html: 404 while off, filled in while on", async () => {
    enabled = false;
    for (const path of ["/explore", "/explore/", "/explore/layers/trees"]) {
      const res = await app.request(path);
      expect(res.status, path).toBe(404);
      expect(await res.text(), path).toContain("<title>Map</title>");
    }
    enabled = true;
    const explore = await app.request("/explore");
    expect(explore.status).toBe(200);
    const html = await explore.text();
    expect(html).toContain("<title>Explore</title>");
    expect(html).not.toContain("noindex");
    const layer = await app.request("/explore/layers/trees");
    expect(layer.status).toBe(200);
    expect(await layer.text()).toContain("<title>Trees · Explore</title>");
    expect((await app.request("/explore/layers/secret")).status).toBe(404);
    expect((await app.request("/explore/app.js")).status).toBe(404);
  });

  it("serves robots.txt and sitemap.xml by the setting, also without a built SPA", async () => {
    for (const target of [app, make({ serverRole: parseServerRoles("api"), pages })]) {
      enabled = false;
      const robotsOff = await target.request("/robots.txt");
      expect(robotsOff.status).toBe(200);
      expect(await robotsOff.text()).toBe("User-agent: *\nDisallow: /\n");
      expect(await (await target.request("/sitemap.xml")).text()).not.toContain("<url>");
      enabled = true;
      expect(await (await target.request("/robots.txt")).text()).toContain(
        "Sitemap: http://localhost:5173/sitemap.xml",
      );
      const sitemap = await target.request("/sitemap.xml");
      expect(sitemap.headers.get("content-type")).toContain("application/xml");
      const xml = await sitemap.text();
      expect(xml).toContain("<loc>http://localhost:5173/explore</loc>");
      expect(xml).toContain("<loc>http://localhost:5173/explore/layers/trees</loc>");
      expect(xml).toContain("<loc>http://localhost:5173/m/city</loc>");
    }
    // The tiles role serves no SPA, so neither file.
    expect(
      (await make({ serverRole: parseServerRoles("tiles"), pages }).request("/robots.txt")).status,
    ).toBe(404);
  });
});

describe("createApp: /api guards (D-045)", () => {
  const app = make({ serverRole: parseServerRoles("all") });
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

  it("answers 404 for a route that doesn't exist, whoever asks (D-220)", async () => {
    for (const who of ["editor", "admin"]) {
      const res = await as(who, "POST");
      expect(res.status, who).toBe(404);
      expect(((await res.json()) as { error: string }).error, who).toBe("route_not_found");
    }
    const ogc = await app.request("/ogc/nothing/here");
    expect(ogc.status).toBe(404);
    expect(await ogc.json()).toEqual({ code: "NotFound", description: expect.any(String) });
  });

  it("refuses a change from another origin", async () => {
    expect((await as("admin", "DELETE", "http://localhost:5173")).status).toBe(404);
    expect((await as("admin", "POST", "http://elsewhere.test")).status).toBe(403);
  });
});

describe("createApp: tile-token exchange (D-044)", () => {
  const app = make({ serverRole: parseServerRoles("all") });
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
    const tilesOnly = make({ serverRole: parseServerRoles("tiles") });
    expect((await tilesOnly.request("/api/tile-tokens", { method: "POST" })).status).toBe(404);
  });
});

describe("createApp: /ogc mounted, both landing forms", () => {
  const app = make({ serverRole: parseServerRoles("tiles") });
  it.each(["/ogc", "/ogc/"])("answers %s", async (path) => {
    const res = await app.request(path, { headers: { accept: "application/json" } });
    expect(res.status).toBe(200);
  });
});

describe("createApp: health says whether email is on (D-120)", () => {
  it.each([
    [false, undefined],
    [true, true],
  ])("email: %s", async (email, setting) => {
    const app = make(
      { serverRole: parseServerRoles("all") },
      setting === undefined ? {} : { email: setting },
    );
    const body = await (await app.request("/api/health")).json();
    expect(body).toMatchObject({ status: "ok", email });
    expectDocumented("apiHealth", 200, body);
  });
});

describe("createApp: health says when Hatchet's token ends (D-223)", () => {
  const ending = { status: "expires_soon", expiresAt: "2027-01-01T00:00:00.000Z" } as const;

  it.each(["all", "api", "background"])("for the role %s", async (role) => {
    const app = make({ serverRole: parseServerRoles(role), hatchetToken: () => ending });
    const body = await (await app.request("/api/health")).json();
    expect(body).toMatchObject({ status: "ok", hatchetToken: ending });
  });

  it("documented, also when there is nothing to say", async () => {
    for (const hatchetToken of [() => ending, () => null]) {
      const app = make({ serverRole: parseServerRoles("all"), hatchetToken });
      const body = await (await app.request("/api/health")).json();
      expect(body).toMatchObject({ hatchetToken: hatchetToken() });
      expectDocumented("apiHealth", 200, body);
    }
  });
});

describe("createApp: forgot password (D-120)", () => {
  const APP = "http://localhost:5173";
  /** A users service that records forgot-password requests. */
  const recording = (delivery: Delivery = { status: "sent", to: "x" }) => {
    const asked: string[] = [];
    const users = {
      requestPasswordReset: async (email: string) => {
        asked.push(email);
        return delivery;
      },
    } as unknown as UserService;
    return { asked, users };
  };
  const ask = (app: ReturnType<typeof createApp>, body: unknown, headers = {}) =>
    app.request("/api/password-resets", {
      method: "POST",
      headers: { "content-type": "application/json", origin: APP, ...headers },
      body: JSON.stringify(body),
    });

  it("answers 404 email_off when email is off, and asks for nothing", async () => {
    const { asked, users } = recording();
    const res = await ask(make({ serverRole: parseServerRoles("all") }, { users }), {
      email: "a@example.test",
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: "email_off",
      message: "Email is not set up on this server.",
    });
    expect(asked).toEqual([]);
  });

  it("answers 202 accepted, then asks the service, with the address in lower case", async () => {
    const { asked, users } = recording();
    const app = make({ serverRole: parseServerRoles("all") }, { users, email: true });
    const res = await ask(app, { email: " Ada@Example.TEST " });
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body).toEqual({ status: "accepted" });
    expectDocumented("requestPasswordReset", 202, body);
    await vi.waitFor(() => expect(asked).toEqual(["ada@example.test"]));
  });

  it("refuses a bad body with 400 invalid_body", async () => {
    const app = make(
      { serverRole: parseServerRoles("all") },
      { users: recording().users, email: true },
    );
    for (const body of [{}, { email: "nope" }, { email: "a@b.test", extra: 1 }]) {
      const res = await ask(app, body);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_body");
    }
  });

  it("logs a failed send without the full address", async () => {
    const { users } = recording({ status: "failed", to: "ada@example.test", error: "Nope" });
    const log = vi.fn();
    const app = make({ serverRole: parseServerRoles("all") }, { users, email: true, log });
    expect((await ask(app, { email: "ada@example.test" })).status).toBe(202);
    await vi.waitFor(() => expect(log).toHaveBeenCalledOnce());
    const line = String(log.mock.calls[0]?.[0]);
    expect(line).toContain("ad***@example.test");
    expect(line).toContain("Nope");
    expect(line).not.toContain("ada@example.test");
  });

  it("limits each client address to 10 an hour (429), each email to 3 an hour (silent 202)", async () => {
    const { asked, users } = recording();
    const app = make(
      { serverRole: parseServerRoles("all") },
      { users, email: true, rateLimits: createRateLimits(), clientAddress: clientAddress(true) },
    );
    const from = (ip: string) => ({ "x-forwarded-for": ip });
    for (let i = 0; i < 5; i++) {
      expect((await ask(app, { email: "ada@example.test" }, from(`10.0.0.${i}`))).status).toBe(202);
    }
    // Five accepted, three acted on.
    await vi.waitFor(() => expect(asked).toHaveLength(3));
    await new Promise((r) => setTimeout(r, 20));
    expect(asked).toHaveLength(3);

    for (let i = 0; i < 10; i++) {
      expect((await ask(app, { email: `u${i}@example.test` }, from("192.0.2.1"))).status).toBe(202);
    }
    const res = await ask(app, { email: "other@example.test" }, from("192.0.2.1"));
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(3500);
    expect(await res.json()).toEqual({
      error: "rate_limited",
      message: "Too many attempts. Try again in 60 minutes.",
    });
    // Another address is not limited.
    expect((await ask(app, { email: "other@example.test" }, from("192.0.2.2"))).status).toBe(202);
  });
});

describe("createApp: auth rate limits (D-121)", () => {
  const post = (app: ReturnType<typeof createApp>, path: string, ip: string) =>
    app.request(`/api/auth/${path}`, {
      method: "POST",
      headers: { origin: "http://localhost:5173", "x-forwarded-for": ip },
    });
  const make429 = () =>
    make(
      { serverRole: parseServerRoles("all") },
      { rateLimits: createRateLimits(), clientAddress: clientAddress(true) },
    );

  it("lets 10 sign-ins a minute through per address", async () => {
    const app = make429();
    for (let i = 0; i < 10; i++)
      expect((await post(app, "sign-in/email", "1.1.1.1")).status).toBe(200);
    const res = await post(app, "sign-in/email", "1.1.1.1");
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(((await res.json()) as { error: string }).error).toBe("rate_limited");
    // Another address, and the other auth endpoints, are counted apart.
    expect((await post(app, "sign-in/email", "2.2.2.2")).status).toBe(200);
    expect((await post(app, "sign-out", "1.1.1.1")).status).toBe(200);
  });

  it("lets 10 tries of an invite or reset link a minute through per address", async () => {
    const users = {
      invitation: async () => {
        throw new ApiError(404, "invalid_link", "No.");
      },
    } as unknown as UserService;
    const app = make(
      { serverRole: parseServerRoles("all") },
      { users, rateLimits: createRateLimits(), clientAddress: clientAddress(true) },
    );
    const open = (ip: string) =>
      app.request("/api/invitations/unknown", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": ip },
        body: JSON.stringify({ password: "a long password" }),
      });
    for (let i = 0; i < 10; i++) expect((await open("1.1.1.1")).status).toBe(404);
    const res = await open("1.1.1.1");
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    // Another address, and signing in, are counted apart.
    expect((await open("2.2.2.2")).status).toBe(404);
    expect((await post(app, "sign-in/email", "1.1.1.1")).status).toBe(200);
  });

  it("lets 60 other auth requests a minute through per address; reads are not limited", async () => {
    const app = make429();
    for (let i = 0; i < 60; i++) expect((await post(app, "sign-out", "3.3.3.3")).status).toBe(200);
    expect((await post(app, "change-password", "3.3.3.3")).status).toBe(429);
    expect((await post(app, "sign-in/email", "3.3.3.3")).status).toBe(200);
    for (let i = 0; i < 70; i++) {
      expect((await app.request("/api/auth/get-session")).status).toBe(200);
    }
  });

  /** Sign-ins answered as better-auth would: 200 for this password only. */
  const makeSignIn = (now = () => 0) =>
    make(
      { serverRole: parseServerRoles("all") },
      {
        rateLimits: createRateLimits(now),
        clientAddress: clientAddress(true),
        authHandler: async (request) => {
          const text = await request.text();
          return new Response(null, { status: text.includes("right") ? 200 : 401 });
        },
      },
    );
  const signIn = (
    app: ReturnType<typeof createApp>,
    ip: string,
    password: string,
    email = "ada@example.test",
    form = false,
  ) =>
    app.request("/api/auth/sign-in/email", {
      method: "POST",
      headers: {
        "content-type": form ? "application/x-www-form-urlencoded" : "application/json",
        "x-forwarded-for": ip,
      },
      body: form
        ? new URLSearchParams({ email, password }).toString()
        : JSON.stringify({ email, password }),
    });

  it("counts wrong passwords for one address from everywhere, and never shuts anyone out (D-223)", async () => {
    let t = 0;
    const app = makeSignIn(() => t);
    // Signing in rightly never counts.
    for (let i = 0; i < 40; i++) {
      expect((await signIn(app, `10.1.0.${i}`, "right")).status).toBe(200);
    }
    for (let i = 0; i < 30; i++) {
      const email = i % 2 ? "ada@example.test" : "ADA@Example.test";
      expect((await signIn(app, `10.2.0.${i}`, "wrong", email, i % 3 === 0)).status).toBe(401);
    }
    // Now each client has three tries in five minutes, those who guessed and the person.
    for (let i = 0; i < 3; i++) expect((await signIn(app, "10.3.0.1", "wrong")).status).toBe(401);
    const res = await signIn(app, "10.3.0.1", "right");
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBe(300);
    expect((await signIn(app, "10.4.0.1", "right")).status).toBe(200);
    // Nobody else is held up.
    expect((await signIn(app, "10.3.0.1", "right", "bo@example.test")).status).toBe(200);
    t = 5 * 60_000;
    expect((await signIn(app, "10.3.0.1", "right")).status).toBe(200);
    t = 10 * 60_000;
    for (let i = 0; i < 9; i++) expect((await signIn(app, "10.3.0.1", "right")).status).toBe(200);
  });

  it("takes small bodies only where nobody is signed in yet (D-223)", async () => {
    const app = make429();
    const send = (path: string, bytes: number) =>
      app.request(`/api/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ x: "x".repeat(bytes) }),
      });
    for (const path of ["auth/sign-in/social", "invitations/x", "password-resets"]) {
      const res = await send(path, 17 * 1024);
      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({
        error: "body_too_large",
        message: "This is too large: Karta takes at most 16 KB here. Send less at once.",
      });
    }
    expect((await send("auth/sign-in/social", 15 * 1024)).status).toBe(200);
  });

  it("limits nothing without the limits (tests and integration suites)", async () => {
    const app = make({ serverRole: parseServerRoles("all") });
    for (let i = 0; i < 20; i++)
      expect((await post(app, "sign-in/email", "4.4.4.4")).status).toBe(200);
  });
});

describe("createApp: errors of the public routes (D-223)", () => {
  const app = make({ serverRole: parseServerRoles("all") });

  it("are never kept: an address that says no today may say yes tomorrow", async () => {
    for (const path of [
      "/ogc/collections/private",
      "/ogc/collections/private/tiles/WebMercatorQuad/0/0/0",
      "/pub/layers/private/style.json",
      "/pub/maps/private/style.json",
      "/pub/no-such-route",
    ]) {
      const res = await app.request(path);
      expect(res.status, path).toBe(404);
      expect(res.headers.get("cache-control"), path).toBe("no-store");
    }
    // Everything else says for itself how long it is kept.
    expect((await app.request("/ogc/collections")).headers.get("cache-control")).toBe(
      "private, no-cache",
    );
  });

  it("refuse an address with a NUL, which PostgreSQL has no text for", async () => {
    for (const path of ["/pub/catalogue/layers/a%00b", "/pub/catalogue?q=%00", "/m/%00"]) {
      const res = await app.request(path);
      expect(res.status, path).toBe(400);
      expect(await res.json(), path).toMatchObject({ error: "invalid_address" });
    }
    const ogc = await app.request("/ogc/collections/a%00");
    expect(ogc.status).toBe(400);
    expect(await ogc.json()).toMatchObject({ code: "InvalidParameterValue" });
    // A percent sign of its own is not one.
    expect((await app.request("/ogc/collections/a%2500")).status).toBe(404);
  });
});

describe("when the database has too much to do (D-223)", () => {
  const failing = (cause: unknown) =>
    make({ serverRole: parseServerRoles("all") }, {}, () =>
      // As drizzle wraps it.
      Promise.reject(new Error("Failed query", { cause })),
    );
  const timeout = Object.assign(new DatabaseError("canceling statement", 1, "error"), {
    code: "57014",
  });

  it.each([
    [new TooBusyError(), "server_busy", "ServerBusy"],
    [timeout, "query_timed_out", "QueryTimedOut"],
  ])("answers 503, and says when to ask again: %s", async (cause, code, ogcCode) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const app = failing(cause);
    const pub = await app.request("/pub/layers/x/style.json");
    const ogc = await app.request("/ogc/collections");
    for (const res of [pub, ogc]) {
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("5");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      expect(res.headers.get("access-control-expose-headers")).toContain("Retry-After");
    }
    expect(await pub.json()).toMatchObject({ error: code, message: expect.any(String) });
    expect(await ogc.json()).toMatchObject({ code: ogcCode, description: expect.any(String) });
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it("still answers 500 for what is a fault", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await failing(new Error("broken")).request("/pub/layers/x/style.json")).status).toBe(
      500,
    );
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });
});
