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

let changes = 0;
let checkResult: Awaited<ReturnType<BasemapService["check"]>> = { ok: true, name: "Streets" };

function make(over: { get?: object } = {}) {
  const maps: MapService = {
    list: record("list", []),
    count: async () => 0,
    get: record("get", over.get ?? { id: "m", teams: [] }) as unknown as MapService["get"],
    create: record("create", { id: "m", teams: [] }) as unknown as MapService["create"],
    replace: record("replace", { id: "m", teams: [] }) as unknown as MapService["replace"],
    fieldWarnings: async () => [],
    update: record("update", { id: "m", teams: [] }) as unknown as MapService["update"],
    duplicate: record("duplicate", { id: "m2", teams: [] }) as unknown as MapService["duplicate"],
    restore: record("restore", {}) as unknown as MapService["restore"],
    remove: record("remove", undefined),
    usingLayer: record("usingLayer", {
      maps: [{ id: "m", slug: "m", title: "M", blocksDelete: false, opensLayer: false }],
      otherMaps: 0,
      otherOpening: 0,
    }),
    setVisibility: record("setVisibility", {
      id: "m",
      teams: [],
    }) as unknown as MapService["setVisibility"],
    setListed: record("setListed", { id: "m", teams: [] }) as unknown as MapService["setListed"],
    checkEditable: record("checkEditable", undefined),
    setThumbnail: record("setThumbnail", { before: null }),
    clearThumbnail: record("clearThumbnail", null),
    thumbnailOf: record("thumbnailOf", null),
    shareWithTeam: record("shareWithTeam", {
      id: "m",
      teams: [],
    }) as unknown as MapService["shareWithTeam"],
    unshareTeam: record("unshareTeam", {
      id: "m",
      teams: [],
    }) as unknown as MapService["unshareTeam"],
    teamChoices: record("teamChoices", []) as MapService["teamChoices"],
    createWhole: record("createWhole", { id: "m" }) as MapService["createWhole"],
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
        if (who === "editor")
          return {
            ...ADMIN,
            role: "viewer",
            isAdmin: false,
            teams: [{ id: "t-own", name: "Own" }],
          };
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
      users: unusedService(),
      teams: unusedService(),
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
    expect(await res.json()).toEqual({
      map: { id: "m", teams: [], canEdit: true, canEditWithoutClosed: false, canMakePublic: true },
      warnings: [],
    });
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
          // No actor: an admin edits every map.
          expect.objectContaining({ id: ADMIN.id, isAdmin: true }),
        ],
      },
    ]);
  });

  it("passes on an admin's confirmation that shares grant the added layers (D-168)", async () => {
    await send("/api/maps/M", jsonBody("PUT", doc({ grantLayers: true })));
    expect(calls[0]?.args[1]).toMatchObject({ grantLayers: true });
    expect((await send("/api/maps/M", jsonBody("PUT", doc({ grantLayers: 1 })))).status).toBe(400);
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

  it("sets the visibility for anyone the service lets, and refuses anything but public or private", async () => {
    const res = await send("/api/maps/M/visibility", jsonBody("POST", { visibility: "public" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      map: { id: "m", teams: [], canEdit: true, canEditWithoutClosed: false, canMakePublic: true },
    });
    expect(calls).toEqual([
      {
        name: "setVisibility",
        args: ["M", "public", expect.objectContaining({ id: ADMIN.id, isAdmin: true })],
      },
    ]);
    expect(changes).toBe(1);
    for (const body of [{}, { visibility: "shared" }, { visibility: "public", x: 1 }]) {
      const bad = await send("/api/maps/M/visibility", jsonBody("POST", body));
      expect(bad.status).toBe(400);
    }
    const editor = await send(
      "/api/maps/M/visibility",
      jsonBody("POST", { visibility: "private" }, "editor"),
    );
    // An owner may always make their map private, whatever their role is now (D-170).
    expect(editor.status).toBe(200);
    expect(calls[1]?.args).toEqual([
      "M",
      "private",
      expect.objectContaining({ id: ADMIN.id, isAdmin: false }),
    ]);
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
    const elsewhere = await send("/api/maps/M", jsonBody("PATCH", { visibility: "private" }));
    expect(elsewhere.status).toBe(400);
    expect(await elsewhere.text()).toContain("POST /api/maps/{id}/visibility");
    expect((await send("/api/maps/M/duplicate", { method: "POST" })).status).toBe(201);
    expect((await send("/api/maps/M/duplicate", jsonBody("POST", { title: "Copy" }))).status).toBe(
      201,
    );
    expect((await send("/api/maps/M/duplicate", jsonBody("POST", { title: "" }))).status).toBe(400);
    expect((await send("/api/maps/M", { method: "DELETE" })).status).toBe(204);
    const admin = expect.objectContaining({ id: ADMIN.id, isAdmin: true });
    expect(calls).toEqual([
      { name: "create", args: [{ title: "City", layerIds: [L1] }, ADMIN.id, admin] },
      { name: "update", args: ["M", { title: "B", slug: "b", description: null }, admin] },
      { name: "duplicate", args: ["M", undefined, ADMIN.id, admin] },
      { name: "duplicate", args: ["M", "Copy", ADMIN.id, admin] },
      { name: "remove", args: ["M", admin] },
    ]);
  });

  it("passes a non-admin on as the actor, with what their role reads (D-085)", async () => {
    const viewer = "editor";
    expect((await send("/api/maps", { who: viewer })).status).toBe(200);
    expect((await send("/api/maps/M", { who: viewer })).status).toBe(200);
    expect((await send("/api/maps", jsonBody("POST", { title: "Mine" }, viewer))).status).toBe(201);
    expect((await send("/api/maps/M", jsonBody("PUT", doc(), viewer))).status).toBe(200);
    expect((await send("/api/maps/M", jsonBody("PATCH", { title: "B" }, viewer))).status).toBe(200);
    expect((await send("/api/maps/M/duplicate", { method: "POST", who: viewer })).status).toBe(201);
    expect((await send("/api/maps/M", { method: "DELETE", who: viewer })).status).toBe(204);
    expect(calls.map((c) => c.name)).toEqual([
      "list",
      "get",
      "create",
      "replace",
      "update",
      "duplicate",
      "remove",
    ]);
    for (const call of calls) {
      const actor = call.args.at(-1) as { id: string; isAdmin: boolean; unreadable: unknown };
      expect(actor).toMatchObject({ id: ADMIN.id, isAdmin: false });
      // No catalog in this app: fail closed, no layer is readable.
      expect(await (actor.unreadable as (ids: string[]) => Promise<string[]>)([L1])).toEqual([L1]);
    }
  });

  it("answers canEdit for the caller: admins, or the owner of a private map with no active key or admin share", async () => {
    const answer = async (map: object, who: string) => {
      const app = make({ get: map });
      const res = await app.request("/api/maps/M", { headers: { "x-test-user": who } });
      return ((await res.json()) as { map: { canEdit: boolean } }).map.canEdit;
    };
    const own = {
      id: "m",
      owner: { id: ADMIN.id, name: "Ada" },
      visibility: "private",
      activeKeyCount: 0,
      publishable: false,
      teams: [] as { id: string; name: string; grants: boolean }[],
    };
    expect(await answer(own, "editor")).toBe(true);
    // An admin shared it with a team (D-133); the owner's own share doesn't block.
    const team = { id: "r-team", name: "Team" };
    expect(await answer({ ...own, teams: [{ ...team, grants: true }] }, "editor")).toBe(false);
    expect(await answer({ ...own, teams: [{ ...team, grants: true }] }, "admin")).toBe(true);
    expect(await answer({ ...own, teams: [{ ...team, grants: false }] }, "editor")).toBe(true);
    // An admin made a map key for it (D-113).
    expect(await answer({ ...own, activeKeyCount: 1 }, "editor")).toBe(false);
    expect(await answer({ ...own, activeKeyCount: 1 }, "admin")).toBe(true);
    expect(await answer({ ...own, visibility: "public" }, "editor")).toBe(false);
    expect(await answer({ ...own, owner: { id: "someone", name: "S" } }, "editor")).toBe(false);
    expect(await answer({ ...own, owner: null, visibility: "public" }, "admin")).toBe(true);
    // Its layers let the owner make it public (D-170).
    const open = { ...own, visibility: "public", publishable: true };
    expect(await answer(open, "editor")).toBe(true);
    expect(await answer({ ...open, activeKeyCount: 1 }, "editor")).toBe(false);
    expect(await answer({ ...open, teams: [{ ...team, grants: true }] }, "editor")).toBe(false);
    expect(await answer({ ...open, owner: { id: "someone", name: "S" } }, "editor")).toBe(false);
  });

  it("answers canMakePublic for the caller (D-170), and never the reason", async () => {
    const answer = async (map: object, who: string) => {
      const res = await make({ get: map }).request("/api/maps/M", {
        headers: { "x-test-user": who },
      });
      const { map: got } = (await res.json()) as { map: Record<string, unknown> };
      expect(got).not.toHaveProperty("publishable");
      return got.canMakePublic;
    };
    const own = {
      id: "m",
      owner: { id: ADMIN.id, name: "Ada" },
      visibility: "private",
      activeKeyCount: 0,
      publishable: true,
      teams: [] as { id: string; name: string; grants: boolean }[],
    };
    expect(await answer(own, "editor")).toBe(true);
    expect(await answer({ ...own, visibility: "public" }, "editor")).toBe(true);
    expect(await answer({ ...own, publishable: false }, "editor")).toBe(false);
    expect(await answer({ ...own, activeKeyCount: 1 }, "editor")).toBe(false);
    const granting = [{ id: "t", name: "T", grants: true }];
    expect(await answer({ ...own, teams: granting }, "editor")).toBe(false);
    expect(await answer({ ...own, owner: null, publishable: false }, "admin")).toBe(true);
  });

  it("lists every team to admins and the owner, and to another reader only their own", async () => {
    const shared = {
      id: "m",
      owner: { id: "someone", name: "S" },
      visibility: "private",
      activeKeyCount: 0,
      teams: [
        { id: "t-own", name: "Own", grants: false },
        { id: "t-other", name: "Other", grants: false },
      ],
    };
    const seen = async (map: object, who: string) => {
      const res = await make({ get: map }).request("/api/maps/M", {
        headers: { "x-test-user": who },
      });
      const { map: got } = (await res.json()) as { map: { teams: { id: string }[] } };
      return got.teams.map((t) => t.id);
    };
    expect(await seen(shared, "editor")).toEqual(["t-own"]);
    expect(await seen(shared, "admin")).toEqual(["t-own", "t-other"]);
    expect(await seen({ ...shared, owner: { id: ADMIN.id, name: "A" } }, "editor")).toEqual([
      "t-own",
      "t-other",
    ]);
  });

  it("answers the maps a layer is in", async () => {
    expect((await send("/api/layers/L/maps", { who: "nobody" })).status).toBe(401);
    const res = await send("/api/layers/L/maps");
    expect(await res.json()).toEqual({
      maps: [{ id: "m", slug: "m", title: "M", blocksDelete: false, opensLayer: false }],
      otherMaps: 0,
      otherOpening: 0,
    });
    expect((await send("/api/maps", { who: "nobody" })).status).toBe(401);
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
    const basemap = { name: "OSM", type: "raster_tiles", url: "https://t.example/{z}/{x}/{y}.png" };
    expect((await send("/api/basemaps", jsonBody("POST", basemap, "editor"))).status).toBe(403);
    expect(changes).toBe(1);
    // The tile-token exchange changes nothing in the catalog.
    expect((await send("/api/tile-tokens", jsonBody("POST", {}))).status).toBe(200);
    expect(changes).toBe(1);
  });
});
