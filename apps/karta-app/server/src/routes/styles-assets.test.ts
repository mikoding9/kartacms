import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import type { FontService } from "../assets/fonts.js";
import type { SpriteSetService } from "../assets/sprites.js";
import type { CurrentUser } from "../auth/guard.js";
import { ApiError } from "../errors.js";
import type { PermissionService } from "../permissions/service.js";
import type { Layer, LayerRegistry } from "../registry/layers.js";
import type { StyleService } from "../styles/service.js";
import { unusedService } from "../testing/catalog.js";
import { createTileTokenService } from "../tiles/token.js";
import { apiRoutes } from "./api.js";

const ADMIN: CurrentUser = {
  id: "11111111-1111-4111-8111-111111111111",
  email: "a@example.test",
  name: "A",
  role: "admin",
  isAdmin: true,
  teams: [],
};

const calls: { name: string; args: unknown[] }[] = [];
const record =
  <T>(name: string, value: T) =>
  async (...args: unknown[]) => {
    calls.push({ name, args });
    return value;
  };

function make() {
  const styles: StyleService = {
    list: record("list", []),
    listFor: record("listFor", new Map()),
    get: record("get", { id: "s" }) as StyleService["get"],
    create: record("create", { id: "s" }) as StyleService["create"],
    update: record("update", { id: "s" }) as StyleService["update"],
    remove: record("remove", undefined),
    setDefault: record("setDefault", { id: "l" }) as StyleService["setDefault"],
    attributeStats: record("stats", { count: 0 }) as StyleService["attributeStats"],
  };
  const spriteSets = {
    ...unusedService<SpriteSetService>(),
    iconSvg: async () => ({ body: new Response("<svg/>").body }),
    addIcons: record("addIcons", { icons: [], job: { id: "j" } }),
  } as unknown as SpriteSetService;
  const fonts = {
    ...unusedService<FontService>(),
    upload: record("upload", { font: { id: "f" }, job: { id: "j" } }),
  } as unknown as FontService;
  const app = new Hono();
  app.route(
    "/api",
    apiRoutes({
      authHandler: async () => new Response(null),
      resolveUser: async (h) => {
        const who = h.get("x-test-user");
        if (who === "admin") return ADMIN;
        if (who === "editor") return { ...ADMIN, role: "viewer", isAdmin: false };
        return null;
      },
      publicAppUrl: "http://localhost:5173",
      // Layer L is readable by the editor's role; M exists but is not (D-085).
      registry: {
        ...unusedService<LayerRegistry>(),
        get: async (id: string) => {
          if (id === "L" || id === "M") return { id } as Layer;
          throw new ApiError(404, "layer_not_found", "No layer.");
        },
        editStates: async (layers) =>
          new Map(layers.map((l) => [l.id, { block: "not_upload" as const, editing: null }])),
      },
      permissions: {
        ...unusedService<PermissionService>(),
        managers: async () => new Map(),
        openUploads: async () => new Set(),
        downloadableOriginals: async () => new Set(),
        access: async (_user, layers) =>
          new Map(
            layers
              .filter((l) => l.id === "L")
              .map((l) => [
                l.id,
                {
                  read: "whole" as const,
                  export: false,
                  write: false,
                  manage: false,
                  makePublic: false,
                  managedBy: [],
                },
              ]),
          ),
        readAccess: async (_user, layers) =>
          new Map(layers.filter((l) => l.id === "L").map((l) => [l.id, "whole" as const])),
      },
      uploads: unusedService(),
      jobs: unusedService(),
      tokens: createTileTokenService({ secret: "t".repeat(40), ttlSeconds: 300 }),
      styles,
      spriteSets,
      fonts,
      maps: unusedService(),
      basemaps: unusedService(),
      apiKeys: unusedService(),
      users: unusedService(),
      teams: unusedService(),
    }),
  );
  return app;
}

const send = (path: string, init: RequestInit & { who?: string } = {}) =>
  make().request(path, {
    ...init,
    headers: { "x-test-user": init.who ?? "admin", ...(init.headers ?? {}) },
  });
const jsonBody = (method: string, body: unknown, who?: string) => ({
  method,
  body: JSON.stringify(body),
  headers: { "content-type": "application/json" },
  ...(who ? { who } : {}),
});

beforeEach(() => {
  calls.length = 0;
});

describe("style routes", () => {
  it("parses bodies and passes them on", async () => {
    const res = await send("/api/layers/L/styles", jsonBody("POST", { name: "A", copyFrom: "S" }));
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ style: { id: "s" } });
    expect(calls).toEqual([
      {
        name: "create",
        args: ["L", { name: "A", copyFrom: "S" }, expect.objectContaining({ isAdmin: true })],
      },
    ]);
    expect(
      (await send("/api/layers/L/styles/S", jsonBody("PATCH", { spec: { layers: [] } }))).status,
    ).toBe(200);
    expect((await send("/api/layers/L/styles/S", { method: "DELETE" })).status).toBe(204);
    expect((await send("/api/layers/L/styles/S/default", { method: "POST" })).status).toBe(200);
  });

  it("refuses bad bodies and non-admins", async () => {
    expect((await send("/api/layers/L/styles", jsonBody("POST", { name: "" }))).status).toBe(400);
    expect((await send("/api/layers/L/styles", jsonBody("POST", { name: "A", x: 1 }))).status).toBe(
      400,
    );
    expect(
      (await send("/api/layers/L/styles", jsonBody("POST", { name: "A" }, "editor"))).status,
    ).toBe(403);
    expect((await send("/api/layers/L/styles", { who: "editor" })).status).toBe(200);
    // A layer the role cannot read, and an unknown one, look the same.
    for (const path of ["/api/layers/M/styles", "/api/layers/M/styles/S", "/api/layers/X/styles"]) {
      const res = await send(path, { who: "editor" });
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ error: "layer_not_found" });
    }
    const huge = await send(
      "/api/layers/L/styles/S",
      jsonBody("PATCH", { spec: { layers: [{ id: "x".repeat(3 * 1024 * 1024) }] } }),
    );
    expect(huge.status).toBe(413);
    expect(await huge.json()).toEqual({
      error: "body_too_large",
      message: "The style is larger than 2 MB.",
    });
    expect(calls.map((c) => c.name)).toEqual(["list"]);
  });

  it("reads classes for the stats: 2 to 10, 5 by default", async () => {
    await send("/api/layers/L/attributes/area/stats");
    await send("/api/layers/L/attributes/area/stats?classes=7");
    expect(calls.map((c) => c.args)).toEqual([
      ["L", "area", 5],
      ["L", "area", 7],
    ]);
    for (const bad of ["1", "11", "x", "2.5"]) {
      const res = await send(`/api/layers/L/attributes/area/stats?classes=${bad}`);
      expect(res.status, bad).toBe(400);
    }
  });
});

describe("asset routes: multipart", () => {
  const form = (files: [string, string][], name?: string) => {
    const f = new FormData();
    for (const [filename, text] of files) f.append("file", new File([text], filename));
    if (name !== undefined) f.append("name", name);
    return f;
  };

  it("hands every file and the name to the service", async () => {
    const res = await send("/api/sprite-sets/S/icons", {
      method: "POST",
      body: form([["a.svg", "<svg/>"]], " bench "),
    });
    expect(res.status).toBe(201);
    const args = calls[0]?.args ?? [];
    expect(args[0]).toBe("S");
    expect((args[1] as { filename: string }[]).map((f) => f.filename)).toEqual(["a.svg"]);
    expect(args[2]).toBe("bench");
    expect(args[3]).toBe(ADMIN.id);
  });

  it("serves an icon's SVG to signed-in users only, unable to run script", async () => {
    const path = "/api/sprite-sets/S/icons/I/svg";
    const res = await send(path, { who: "editor" });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<svg/>");
    expect(res.headers.get("content-type")).toBe("image/svg+xml");
    expect(res.headers.get("content-security-policy")).toMatch(/default-src 'none';.*sandbox/);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toMatch(/^private/);
    expect((await send(path, { who: "nobody" })).status).toBe(401);
  });

  it("refuses JSON instead of a form, and more than one font", async () => {
    expect((await send("/api/sprite-sets/S/icons", jsonBody("POST", { file: "x" }))).status).toBe(
      400,
    );
    expect(
      (
        await send("/api/fonts", {
          method: "POST",
          body: form([
            ["a.ttf", "x"],
            ["b.ttf", "y"],
          ]),
        })
      ).status,
    ).toBe(400);
    expect(
      (await send("/api/fonts", { method: "POST", body: form([["a.ttf", "x"]]) })).status,
    ).toBe(201);
  });

  it("refuses an oversized font before reading it", async () => {
    const res = await send("/api/fonts", {
      method: "POST",
      body: form([["big.ttf", "x".repeat(21 * 1024 * 1024)]]),
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: "file_too_large" });
  });
});
