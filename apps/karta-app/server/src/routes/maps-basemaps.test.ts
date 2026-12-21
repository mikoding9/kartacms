import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import type { CurrentUser } from "../auth/guard.js";
import type { BasemapService } from "../basemaps/service.js";
import { ApiError } from "../errors.js";
import type { MapService } from "../maps/service.js";
import { unusedService } from "../testing/catalog.js";
import { createTileTokenService } from "../tiles/token.js";
import { apiRoutes } from "./api.js";

const ADMIN: CurrentUser = {
  id: "11111111-1111-4111-8111-111111111111",
  email: "a@example.test",
  name: "A",
  roleId: "r1",
  roleName: "Admin",
  isAdmin: true,
};

const calls: { name: string; args: unknown[] }[] = [];
const record =
  <T>(name: string, value: T) =>
  async (...args: unknown[]) => {
    calls.push({ name, args });
    return value;
  };

let changes = 0;
let checkResult: Awaited<ReturnType<BasemapService["check"]>> = { ok: true, name: "Streets" };

function make() {
  const maps: MapService = {
    list: record("list", []),
    get: record("get", { id: "m" }) as MapService["get"],
    create: record("create", { id: "m" }) as MapService["create"],
    replace: record("replace", { id: "m" }) as MapService["replace"],
    update: record("update", { id: "m" }) as MapService["update"],
    duplicate: record("duplicate", { id: "m2" }) as MapService["duplicate"],
    remove: record("remove", undefined),
    usingLayer: record("usingLayer", [{ id: "m", slug: "m", title: "M" }]),
    setVisibility: record("setVisibility", { id: "m" }) as MapService["setVisibility"],
  };
  const basemaps: BasemapService = {
    list: record("bList", []),
    create: record("bCreate", { id: "b" }) as BasemapService["create"],
    update: record("bUpdate", { id: "b" }) as BasemapService["update"],
    remove: async (...args) => {
      calls.push({ name: "bRemove", args });
      throw new ApiError(409, "basemap_is_default", "default");
    },
    setDefault: record("bDefault", { id: "b" }) as BasemapService["setDefault"],
    check: async (...args) => {
      calls.push({ name: "bCheck", args });
      return checkResult;
    },
  };
  const app = new Hono();
  app.route(
    "/api",
    apiRoutes({
      authHandler: async () => new Response(null),
      resolveUser: async (h) => {
        const who = h.get("x-test-user");
        if (who === "admin") return ADMIN;
        if (who === "editor") return { ...ADMIN, roleName: "Editor", isAdmin: false };
        return null;
      },
      publicAppUrl: "http://localhost:5173",
      registry: unusedService(),
      uploads: unusedService(),
      jobs: unusedService(),
      tokens: createTileTokenService({ secret: "t".repeat(40), ttlSeconds: 300 }),
      styles: unusedService(),
      spriteSets: unusedService(),
      fonts: unusedService(),
      maps,
      basemaps,
      apiKeys: unusedService(),
      onChange: () => {
        changes++;
      },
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

const L1 = "00000000-0000-4000-8000-000000000001";
const L2 = "00000000-0000-4000-8000-000000000002";

/** A valid PUT body, with the read-only fields a client may echo back. */
const doc = (over: Record<string, unknown> = {}) => ({
  id: "m",
  revision: 3,
  slug: "my-map",
  title: " My map ",
  description: "  ",
  basemapId: null,
  noBasemap: false,
  visibility: "private",
  view: { center: [7.4, 46.9], zoom: 9, bearing: 0, pitch: 0 },
  layers: [
    { layerId: L1, styleId: null, visible: true, opacity: 1, layer: { id: L1 }, styleName: "D" },
    { layerId: L2, styleId: L1, visible: false, opacity: 0.25 },
  ],
  owner: null,
  ...over,
});

beforeEach(() => {
  calls.length = 0;
  changes = 0;
  checkResult = { ok: true, name: "Streets" };
});

describe("map routes", () => {
  it("parses a save, ignores read-only fields, and passes the document on", async () => {
    const res = await send("/api/maps/M", jsonBody("PUT", doc()));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ map: { id: "m" } });
    expect(calls).toEqual([
      {
        name: "replace",
        args: [
          "M",
          {
            revision: 3,
            slug: "my-map",
            title: "My map",
            description: null,
            basemapId: null,
            noBasemap: false,
            view: { center: [7.4, 46.9], zoom: 9, bearing: 0, pitch: 0 },
            layers: [
              { layerId: L1, styleId: null, visible: true, opacity: 1 },
              { layerId: L2, styleId: L1, visible: false, opacity: 0.25 },
            ],
          },
        ],
      },
    ]);
  });

  it("refuses invalid saves with 400 invalid_body", async () => {
    const bad: [string, Record<string, unknown>][] = [
      ["empty title", { title: " " }],
      ["long title", { title: "x".repeat(201) }],
      ["long description", { description: "x".repeat(5001) }],
      ["slug case", { slug: "My-Map" }],
      ["slug dashes", { slug: "my--map" }],
      ["slug end dash", { slug: "map-" }],
      ["long slug", { slug: "a".repeat(101) }],
      ["no revision", { revision: undefined }],
      ["none and a basemap", { noBasemap: true, basemapId: L1 }],
      ["opacity", { layers: [{ layerId: L1, styleId: null, visible: true, opacity: 1.5 }] }],
      [
        "negative opacity",
        { layers: [{ layerId: L1, styleId: null, visible: true, opacity: -0.1 }] },
      ],
      [
        "too many layers",
        {
          layers: Array.from({ length: 101 }, (_, i) => ({
            layerId: `l${i}`,
            styleId: null,
            visible: true,
            opacity: 1,
          })),
        },
      ],
      ["lng", { view: { center: [181, 0], zoom: 1, bearing: 0, pitch: 0 } }],
      ["lat", { view: { center: [0, 85.1], zoom: 1, bearing: 0, pitch: 0 } }],
      ["zoom", { view: { center: [0, 0], zoom: 25, bearing: 0, pitch: 0 } }],
      ["bearing", { view: { center: [0, 0], zoom: 1, bearing: 181, pitch: 0 } }],
      ["pitch", { view: { center: [0, 0], zoom: 1, bearing: 0, pitch: 86 } }],
    ];
    for (const [what, over] of bad) {
      const res = await send("/api/maps/M", jsonBody("PUT", doc(over)));
      expect(res.status, what).toBe(400);
      expect(((await res.json()) as { error: string }).error, what).toBe("invalid_body");
    }
    expect((await send("/api/maps/M", jsonBody("PUT", doc({ view: null })))).status).toBe(200);
    expect(calls.map((c) => c.name)).toEqual(["replace"]);
  });

  it("ignores visibility in a save: it is set on its own (D-071)", async () => {
    for (const visibility of ["public", "private", "anything", undefined]) {
      calls.length = 0;
      const res = await send("/api/maps/M", jsonBody("PUT", doc({ visibility })));
      expect(res.status, String(visibility)).toBe(200);
      expect(calls[0]?.args[1]).not.toHaveProperty("visibility");
    }
  });

  it("sets the visibility, admins only, and refuses anything but public or private", async () => {
    const res = await send("/api/maps/M/visibility", jsonBody("POST", { visibility: "public" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ map: { id: "m" } });
    expect(calls).toEqual([{ name: "setVisibility", args: ["M", "public"] }]);
    expect(changes).toBe(1);
    for (const body of [{}, { visibility: "shared" }, { visibility: "public", x: 1 }]) {
      const bad = await send("/api/maps/M/visibility", jsonBody("POST", body));
      expect(bad.status).toBe(400);
    }
    const editor = await send(
      "/api/maps/M/visibility",
      jsonBody("POST", { visibility: "private" }, "editor"),
    );
    expect(editor.status).toBe(403);
    expect(calls).toHaveLength(1);
  });

  it("creates, renames, duplicates and deletes", async () => {
    const created = await send("/api/maps", jsonBody("POST", { title: "City", layerIds: [L1] }));
    expect(created.status).toBe(201);
    expect((await send("/api/maps", jsonBody("POST", { title: "" }))).status).toBe(400);
    expect((await send("/api/maps", jsonBody("POST", { title: "A", x: 1 }))).status).toBe(400);
    expect(
      (await send("/api/maps/M", jsonBody("PATCH", { title: "B", slug: "b", description: "" })))
        .status,
    ).toBe(200);
    expect((await send("/api/maps/M", jsonBody("PATCH", { slug: "B" }))).status).toBe(400);
    expect((await send("/api/maps/M/duplicate", { method: "POST" })).status).toBe(201);
    expect((await send("/api/maps/M/duplicate", jsonBody("POST", { title: "Copy" }))).status).toBe(
      201,
    );
    expect((await send("/api/maps/M/duplicate", jsonBody("POST", { title: "" }))).status).toBe(400);
    expect((await send("/api/maps/M", { method: "DELETE" })).status).toBe(204);
    expect(calls).toEqual([
      { name: "create", args: [{ title: "City", layerIds: [L1] }, ADMIN.id] },
      { name: "update", args: ["M", { title: "B", slug: "b", description: null }] },
      { name: "duplicate", args: ["M", undefined, ADMIN.id] },
      { name: "duplicate", args: ["M", "Copy", ADMIN.id] },
      { name: "remove", args: ["M"] },
    ]);
  });

  it("is admin-only, reads included (D-067)", async () => {
    for (const path of ["/api/maps", "/api/maps/M", "/api/layers/L/maps"]) {
      expect((await send(path, { who: "editor" })).status, path).toBe(403);
      expect((await send(path, { who: "nobody" })).status, path).toBe(401);
    }
    const res = await send("/api/layers/L/maps");
    expect(await res.json()).toEqual({ maps: [{ id: "m", slug: "m", title: "M" }] });
  });
});

describe("basemap routes", () => {
  it("lists for any signed-in user; changes are for admins", async () => {
    expect((await send("/api/basemaps", { who: "editor" })).status).toBe(200);
    const body = { name: "OSM", type: "raster_tiles", url: "https://tile.example/{z}/{x}/{y}.png" };
    expect((await send("/api/basemaps", jsonBody("POST", body, "editor"))).status).toBe(403);
    expect((await send("/api/basemaps/check", jsonBody("POST", body, "editor"))).status).toBe(403);
  });

  it("parses and validates create and update", async () => {
    const ok = {
      name: " OSM ",
      type: "raster_tiles",
      url: "https://tile.example/{z}/{x}/{y}.png",
      attribution: " ",
    };
    expect((await send("/api/basemaps", jsonBody("POST", ok))).status).toBe(201);
    for (const over of [
      { name: "" },
      { name: "x".repeat(101) },
      { type: "wms" },
      { url: "ftp://tile.example/x" },
      { url: "not a url" },
      { url: `https://x.example/${"a".repeat(2000)}` },
    ]) {
      const res = await send("/api/basemaps", jsonBody("POST", { ...ok, ...over }));
      expect(res.status, JSON.stringify(over).slice(0, 40)).toBe(400);
    }
    expect((await send("/api/basemaps/B", jsonBody("PATCH", { name: "New" }))).status).toBe(200);
    expect((await send("/api/basemaps/B/default", { method: "POST" })).status).toBe(200);
    const del = await send("/api/basemaps/B", { method: "DELETE" });
    expect(del.status).toBe(409);
    expect(await del.json()).toEqual({ error: "basemap_is_default", message: "default" });
    expect(calls).toEqual([
      {
        name: "bCreate",
        args: [
          {
            name: "OSM",
            type: "raster_tiles",
            url: "https://tile.example/{z}/{x}/{y}.png",
            attribution: null,
          },
        ],
      },
      { name: "bUpdate", args: ["B", { name: "New" }] },
      { name: "bDefault", args: ["B"] },
      { name: "bRemove", args: ["B"] },
    ]);
  });

  it("answers the check: ok, or 422 with the reason", async () => {
    const body = { type: "vector_style", url: "https://tiles.example/style.json" };
    const ok = await send("/api/basemaps/check", jsonBody("POST", body));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, name: "Streets" });
    checkResult = { ok: false, error: "basemap_unreachable", message: "down" };
    const down = await send("/api/basemaps/check", jsonBody("POST", body));
    expect(down.status).toBe(422);
    expect(await down.json()).toEqual({ error: "basemap_unreachable", message: "down" });
    expect((await send("/api/basemaps/check", jsonBody("POST", { type: "x" }))).status).toBe(400);
    expect(calls.filter((c) => c.name === "bCheck")).toHaveLength(2);
  });
});

describe("catalog reload after changes", () => {
  it("reloads this replica's catalog after a successful change only", async () => {
    expect((await send("/api/maps")).status).toBe(200);
    expect(changes).toBe(0);
    expect((await send("/api/maps", jsonBody("POST", { title: "New" }))).status).toBe(201);
    expect(changes).toBe(1);
    // Refused: no reload.
    expect((await send("/api/basemaps/b", { method: "DELETE" })).status).toBe(409);
    expect((await send("/api/maps", jsonBody("POST", { title: "" }))).status).toBe(400);
    expect((await send("/api/maps", jsonBody("POST", { title: "X" }, "editor"))).status).toBe(403);
    expect(changes).toBe(1);
    // The tile-token exchange changes nothing in the catalog.
    expect((await send("/api/tile-tokens", jsonBody("POST", {}))).status).toBe(200);
    expect(changes).toBe(1);
  });
});
