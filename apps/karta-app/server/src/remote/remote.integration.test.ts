/**
 * Remote layers through the API (D-091 to D-096), against PostgreSQL and a
 * stub upstream on 127.0.0.1, which the guard reaches only because the test's
 * allowlist names it (D-094).
 */
import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { StyleSpecification } from "@maplibre/maplibre-gl-style-spec";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { CatalogCache, type CatalogSnapshot, loadCatalog } from "../catalog/cache.js";
import { parseServerRoles } from "../config.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { createJobService } from "../jobs/service.js";
import { createMapService } from "../maps/service.js";
import { parseAllowPrivate } from "../net/addresses.js";
import { createProxyFetcher, type ProxyFetcher } from "../net/safe-fetch.js";
import { createPermissionService } from "../permissions/service.js";
import { createLayerRegistry } from "../registry/layers.js";
import { createSecretBox } from "../secrets.js";
import { createStyleService } from "../styles/service.js";
import { noBundledGlyphs, unusedService } from "../testing/catalog.js";
import { fakeQueue } from "../testing/fakes.js";
import { expectDocumented } from "../testing/openapi.js";
import { addPerson, addTeam } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createTileTokenService } from "../tiles/token.js";
import { createRemoteService } from "./service.js";

const APP = "http://remote.example.test";
const SECRET = `s3cr3t-${randomBytes(12).toString("hex")}`;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

interface Seen {
  path: string;
  headers: http.IncomingHttpHeaders;
}

/** The stub upstream: raster and vector tiles, a TileJSON, and a tile behind a key. */
function startUpstream(): Promise<{ server: http.Server; base: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://stub");
    seen.push({ path: `${url.pathname}${url.search}`, headers: req.headers });
    const send = (status: number, type: string, body: Uint8Array | string) => {
      res.writeHead(status, { "content-type": type });
      res.end(body);
    };
    if (/^\/raster\/\d+\/\d+\/\d+\.png$/.test(url.pathname)) return send(200, "image/png", PNG);
    if (/^\/vector\/\d+\/\d+\/\d+\.pbf$/.test(url.pathname)) {
      return send(200, "application/vnd.mapbox-vector-tile", new Uint8Array([0x1a, 0x00]));
    }
    if (url.pathname === "/tiles.json") {
      const host = req.headers.host;
      return send(
        200,
        "application/json",
        JSON.stringify({
          tilejson: "3.0.0",
          tiles: [`http://${host}/vector/{z}/{x}/{y}.pbf`],
          minzoom: 0,
          maxzoom: 14,
          bounds: [10, 50, 11, 51],
          attribution: "© Stub",
          vector_layers: [{ id: "roads" }, { id: "water" }],
        }),
      );
    }
    // A TileJSON whose tiles are on another server, the one in ?at=.
    if (url.pathname === "/elsewhere.json") {
      const ok = req.headers["x-api-key"] === SECRET;
      const tiles = [`${url.searchParams.get("at")}/raster/{z}/{x}/{y}.png`];
      return ok
        ? send(200, "application/json", JSON.stringify({ tilejson: "3.0.0", tiles }))
        : send(403, "text/plain", "forbidden");
    }
    if (/^\/secured\/\d+\/\d+\/\d+\.png$/.test(url.pathname)) {
      const ok = req.headers["x-api-key"] === SECRET && url.searchParams.get("key") === SECRET;
      return ok ? send(200, "image/png", PNG) : send(403, "text/plain", "forbidden");
    }
    if (url.pathname.startsWith("/html/")) return send(200, "text/html", "<html></html>");
    send(404, "text/plain", "not found");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, base: `http://127.0.0.1:${port}`, seen });
    });
  });
}

describe.skipIf(!adminUrl)("remote layers (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let cache: CatalogCache;
  let upstream: Awaited<ReturnType<typeof startUpstream>>;
  let fetcher: ProxyFetcher;
  let closedFetcher: ProxyFetcher;
  let app: ReturnType<typeof createApp>;
  let ownerId: string;
  const tokens = createTileTokenService({ secret: "t".repeat(40), ttlSeconds: 300 });
  /** Every response body the API and /pub sent, for the secret search. */
  const bodies: string[] = [];

  const proxyOptions = (allow: string) => ({
    timeoutMs: 3000,
    maxBytes: 1024 * 1024,
    allowPrivate: parseAllowPrivate(allow),
    maxInFlight: 4,
    queue: 8,
    queueTimeoutMs: 1000,
  });

  beforeAll(async () => {
    upstream = await startUpstream();
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    const ADMIN = await addPerson(testDb, "Ada", "admin");
    ownerId = ADMIN.id;
    const VIEWER = await addPerson(testDb, "Vic", "viewer", [await addTeam(testDb, "Viewers")]);
    db = createDb(testDb.urlFor("karta_app"), "5s");
    cache = new CatalogCache({
      load: () => loadCatalog(db),
      listenUrl: testDb.urlFor("karta_app"),
      ttlMs: 3_600_000,
    });
    await cache.start();
    fetcher = createProxyFetcher(proxyOptions("127.0.0.0/8"));
    closedFetcher = createProxyFetcher(proxyOptions(""));
    const secrets = createSecretBox({ key: randomBytes(32) });
    const registry = createLayerRegistry(db, {
      dataSchema: "karta_data",
      jobs: createJobService(db, fakeQueue()),
    });
    app = createApp({
      serverRole: parseServerRoles("all"),
      pub: {
        catalog: cache,
        tokens,
        basemapStyles: { get: async () => undefined },
        ogcBaseUrl: `${APP}/ogc`,
        pubBaseUrl: `${APP}/pub`,
        glyphs: noBundledGlyphs,
        storage: { get: async () => null, presignGet: async () => "" },
      },
      ogc: {
        catalog: cache,
        tiles: unusedService(),
        tokens,
        baseUrl: `${APP}/ogc`,
        pubBaseUrl: `${APP}/pub`,
        bundledFonts: [],
      },
      api: {
        authHandler: async () => new Response(null),
        resolveUser: async (h) => {
          const who = h.get("x-test-user");
          return who === "admin" ? ADMIN : who === "viewer" ? VIEWER : null;
        },
        publicAppUrl: APP,
        registry,
        uploads: unusedService(),
        jobs: unusedService(),
        tokens,
        styles: createStyleService(db, { pubBaseUrl: `${APP}/pub` }),
        spriteSets: unusedService(),
        fonts: unusedService(),
        maps: createMapService(db),
        basemaps: unusedService(),
        apiKeys: unusedService(),
        users: unusedService(),
        teams: unusedService(),
        permissions: createPermissionService(db),
        catalog: cache,
        onChange: () => cache.invalidate(),
        remote: createRemoteService(db, { fetcher: fetcher.probe, secrets, log: () => {} }),
      },
    });
  });
  afterAll(async () => {
    fetcher?.close();
    closedFetcher?.close();
    await new Promise((r) => upstream?.server.close(r));
    await cache?.stop();
    await db?.$client.end();
    await testDb?.drop();
  });

  async function call(path: string, method = "GET", body?: unknown, user = "admin") {
    const res = await app.request(path, {
      method,
      headers: { "x-test-user": user, "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    bodies.push(text);
    // biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field.
    const json: any = text ? JSON.parse(text) : null;
    return { status: res.status, json };
  }

  async function eventually(ok: (s: CatalogSnapshot) => boolean): Promise<CatalogSnapshot> {
    const deadline = Date.now() + 2000;
    for (;;) {
      const s = await cache.current();
      if (ok(s) || Date.now() > deadline) return s;
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  let rasterId = "";
  let vectorId = "";
  let securedId = "";

  it("probes a raster template through the allowlist, and is refused without it", async () => {
    const { status, json } = await call("/api/remote/probe", "POST", {
      protocol: "xyz",
      url: `${upstream.base}/raster/{z}/{x}/{y}.png`,
    });
    expect(status).toBe(200);
    expectDocumented("probeRemoteSource", 200, json);
    expect(json.probe).toMatchObject({ ok: true, status: 200, contentType: "image/png", bytes: 8 });
    expect(json.derived).toMatchObject({ kind: "raster" });

    const refused = await closedFetcher.probe.fetch(`${upstream.base}/raster/0/0/0.png`).then(
      () => "fetched",
      (e: { code?: string }) => e.code,
    );
    expect(refused).toBe("blocked_address");
  });

  it("probes a TileJSON and derives the source layers", async () => {
    const { json } = await call("/api/remote/probe", "POST", {
      protocol: "tilejson",
      url: `${upstream.base}/tiles.json`,
    });
    expect(json.probe.ok).toBe(true);
    expectDocumented("probeRemoteSource", 200, json);
    expect(json.derived).toMatchObject({
      kind: "vector",
      urlTemplate: `${upstream.base}/vector/{z}/{x}/{y}.pbf`,
      sourceLayers: ["roads", "water"],
      options: { maxZoom: 14, bounds: [10, 50, 11, 51], attribution: "© Stub" },
    });
  });

  it("creates a proxied raster layer and an unproxied vector TileJSON layer", async () => {
    const raster = await call("/api/layers/remote", "POST", {
      title: "Aerial",
      protocol: "xyz",
      url: `${upstream.base}/raster/{z}/{x}/{y}.png`,
      options: { maxZoom: 18, attribution: "© Aerial" },
      proxy: true,
    });
    expect(raster.status).toBe(201);
    expectDocumented("createRemoteLayer", 201, raster.json);
    expect(raster.json.layer).toMatchObject({
      slug: "aerial",
      kind: "raster",
      sourceType: "remote",
      mode: "live",
      visibility: "private",
      maxZoom: 18,
      sourceTable: null,
      remote: { protocol: "xyz", proxy: true, hasSecret: false, secretUpdatedAt: null },
    });
    expect(raster.json.warnings).toEqual([]);
    rasterId = raster.json.layer.id;

    const vector = await call("/api/layers/remote", "POST", {
      title: "Streets",
      protocol: "tilejson",
      url: `${upstream.base}/tiles.json`,
      proxy: false,
    });
    expect(vector.status).toBe(201);
    expectDocumented("createRemoteLayer", 201, vector.json);
    expect(vector.json.layer).toMatchObject({
      kind: "vector",
      extent: [10, 50, 11, 51],
      maxZoom: 14,
      attribution: "© Stub",
      remote: { protocol: "tilejson", proxy: false, options: { sourceLayers: ["roads", "water"] } },
    });
    vectorId = vector.json.layer.id;

    // The starting styles: one raster layer; the geometry style per source layer.
    const rasterStyles = await call(`/api/layers/${rasterId}/styles`);
    expectDocumented("listStyles", 200, rasterStyles.json);
    expect(rasterStyles.json.styles[0].spec.layers).toEqual([
      { id: "raster", type: "raster", paint: { "raster-opacity": 1 } },
    ]);
    const vectorStyles = await call(`/api/layers/${vectorId}/styles`);
    expect(vectorStyles.json.styles[0].spec.layers.map((l: { id: string }) => l.id)).toEqual([
      "fill-roads",
      "line-roads",
      "circle-roads",
      "fill-water",
      "line-water",
      "circle-water",
    ]);
  });

  it("refuses a proxied layer whose probe fails, and saves an unproxied one with a warning", async () => {
    const failed = await call("/api/layers/remote", "POST", {
      title: "Broken",
      protocol: "xyz",
      url: `${upstream.base}/html/{z}/{x}/{y}`,
      proxy: true,
    });
    expect(failed.status).toBe(400);
    expect(failed.json).toMatchObject({
      error: "probe_failed",
      message: "Not a PNG, JPEG, WebP or GIF image.",
    });

    const warned = await call("/api/layers/remote", "POST", {
      title: "Intranet",
      protocol: "xyz",
      url: `${upstream.base}/missing/{z}/{x}/{y}.png`,
      proxy: false,
    });
    expect(warned.status).toBe(201);
    expect(warned.json.warnings).toEqual([
      "Test connection failed: That server has nothing at this address (404). Check it for typing errors. The layer is saved anyway.",
    ]);
  });

  it("refuses rules or a secret without the proxy, and bad input", async () => {
    const rules = await call("/api/layers/remote", "POST", {
      title: "No proxy",
      protocol: "xyz",
      url: `${upstream.base}/raster/{z}/{x}/{y}.png`,
      headerRules: [{ name: "Referer", value: "https://x.test" }],
    });
    expect(rules.status).toBe(400);
    expect(rules.json.error).toBe("proxy_required");
    const secret = await call("/api/layers/remote", "POST", {
      title: "No proxy",
      protocol: "xyz",
      url: `${upstream.base}/raster/{z}/{x}/{y}.png`,
      secret: SECRET,
    });
    expect(secret.json.error).toBe("proxy_required");

    const noXyz = await call("/api/remote/probe", "POST", {
      protocol: "xyz",
      url: `${upstream.base}/raster/tile.png`,
    });
    expect(noXyz.json.error).toBe("invalid_url");
    const creds = await call("/api/remote/probe", "POST", {
      protocol: "tilejson",
      url: "https://user:pw@example.test/tiles.json",
    });
    expect(creds.json.error).toBe("invalid_url");
    const host = await call("/api/remote/probe", "POST", {
      protocol: "xyz",
      url: `${upstream.base}/raster/{z}/{x}/{y}.png`,
      proxy: true,
      headerRules: [{ name: "Host", value: "evil.test" }],
    });
    expect(host.json.error).toBe("invalid_rules");
    const nameSecret = await call("/api/remote/probe", "POST", {
      protocol: "xyz",
      url: `${upstream.base}/raster/{z}/{x}/{y}.png`,
      proxy: true,
      queryRules: [{ name: "{secret}", value: "x" }],
      secret: SECRET,
    });
    expect(nameSecret.json.error).toBe("invalid_rules");
  });

  it("refuses non-admins", async () => {
    const res = await call(
      "/api/remote/probe",
      "POST",
      { protocol: "xyz", url: `${upstream.base}/raster/{z}/{x}/{y}.png` },
      "viewer",
    );
    expect(res.status).toBe(403);
  });

  it("creates a layer with a secret that reaches the upstream only", async () => {
    const before = upstream.seen.length;
    const created = await call("/api/layers/remote", "POST", {
      title: "Secured",
      protocol: "xyz",
      url: `${upstream.base}/secured/{z}/{x}/{y}.png`,
      proxy: true,
      headerRules: [{ name: "X-Api-Key", value: "{secret}" }],
      queryRules: [{ name: "key", value: "{secret}" }],
      secret: SECRET,
    });
    expect(created.status).toBe(201);
    expectDocumented("createRemoteLayer", 201, created.json);
    expect(created.json.layer.remote).toMatchObject({ hasSecret: true });
    expect(created.json.layer.remote.secretUpdatedAt).toEqual(expect.any(String));
    securedId = created.json.layer.id;
    const probed = upstream.seen.slice(before);
    expect(probed.at(-1)?.headers["x-api-key"]).toBe(SECRET);
    expect(probed.at(-1)?.path).toContain(`key=${SECRET}`);

    // Patch without the secret: the stored one is decrypted for the probe.
    const patched = await call(`/api/layers/${securedId}/remote`, "PATCH", {
      options: { maxZoom: 16 },
    });
    expect(patched.status).toBe(200);
    expectDocumented("updateRemoteSource", 200, patched.json);
    expect(patched.json.layer).toMatchObject({ maxZoom: 16, remote: { hasSecret: true } });

    // Test connection on the layer: the stored secret is used, never echoed.
    const rulesNow = {
      headerRules: [{ name: "X-Api-Key", value: "{secret}" }],
      queryRules: [{ name: "key", value: "{secret}" }],
    };
    const tested = await call("/api/remote/probe", "POST", {
      protocol: "xyz",
      url: `${upstream.base}/secured/{z}/{x}/{y}.png`,
      proxy: true,
      ...rulesNow,
      layerId: securedId,
    });
    expect(tested.status).toBe(200);
    expect(tested.json.probe.ok).toBe(true);
    expect(JSON.stringify(tested.json)).not.toContain(SECRET);
    const untested = await call("/api/remote/probe", "POST", {
      protocol: "xyz",
      url: `${upstream.base}/secured/{z}/{x}/{y}.png`,
      proxy: true,
      ...rulesNow,
    });
    expect(untested.status).toBe(400);

    // A wrong secret fails the probe, so nothing is saved.
    const wrong = await call(`/api/layers/${securedId}/remote`, "PATCH", { secret: "nope" });
    expect(wrong.status).toBe(400);
    expect(wrong.json).toMatchObject({
      error: "probe_failed",
      message: "That server refused the request (403). It may want a key or a password.",
    });
  });

  it("sends the secret to another server only when an admin has confirmed it (D-223)", async () => {
    const rules = { headerRules: [{ name: "X-Api-Key", value: "{secret}" }], queryRules: [] };
    const at = "http://127.0.0.2:9";
    const body = {
      title: "Elsewhere",
      protocol: "tilejson",
      url: `${upstream.base}/elsewhere.json?at=${at}`,
      proxy: true,
      ...rules,
      secret: SECRET,
    };
    const refused = await call("/api/layers/remote", "POST", body);
    expect(refused.status).toBe(400);
    expect(refused.json).toMatchObject({ error: "secret_host_unconfirmed", origin: at });
    // Another one's confirmation is none.
    const wrong = { ...body, options: { secretOrigin: "http://127.0.0.3:9" } };
    expect((await call("/api/layers/remote", "POST", wrong)).json.error).toBe(
      "secret_host_unconfirmed",
    );
    const created = await call("/api/layers/remote", "POST", {
      ...body,
      options: { secretOrigin: at },
    });
    expect(created.status).toBe(201);
    expectDocumented("createRemoteLayer", 201, created.json);
    const { id, remote } = created.json.layer;
    expect(remote).toMatchObject({
      urlTemplate: `${at}/raster/{z}/{x}/{y}.png`,
      options: { secretOrigin: at },
    });
    const patch = (changes: unknown) => call(`/api/layers/${id}/remote`, "PATCH", changes);
    // It stays confirmed, and one from before this was asked is asked for now.
    expect((await patch(rules)).status).toBe(200);
    expect((await patch({ options: {} })).json.error).toBe("secret_host_unconfirmed");
    expect((await patch({ options: { secretOrigin: at } })).status).toBe(200);
    // The stored secret goes to no further server, confirmed or not.
    const moved = {
      url: `${upstream.base}/elsewhere.json?at=http://127.0.0.3:9`,
      options: { secretOrigin: "http://127.0.0.3:9" },
    };
    expect((await patch(moved)).json.error).toBe("secret_needed");
    expect((await patch({ ...moved, secret: SECRET })).status).toBe(200);
    // Tiles on the address's own server need nobody's word, and leave none behind.
    const home = { url: `${upstream.base}/elsewhere.json?at=${upstream.base}` };
    const own = await patch(home);
    expect(own.status).toBe(200);
    expect(own.json.layer.remote.options.secretOrigin).toBeUndefined();
    // Without a secret there is nothing to confirm.
    const open = await call("/api/layers/remote", "POST", {
      title: "Open",
      protocol: "xyz",
      url: `${upstream.base}/raster/{z}/{x}/{y}.png`,
      options: { secretOrigin: at },
      proxy: true,
    });
    expect(open.json.layer.remote.options.secretOrigin).toBeUndefined();
    for (const made of [id, open.json.layer.id]) {
      await testDb.query("superuser", "delete from karta.layers where id = $1", [made]);
    }
  });

  it("uses the stored secret for its own server only, and forgets it with that (D-223)", async () => {
    const other = await startUpstream();
    try {
      const path = "/secured/{z}/{x}/{y}.png";
      const rules = {
        headerRules: [{ name: "X-Api-Key", value: "{secret}" }],
        queryRules: [{ name: "key", value: "{secret}" }],
      };
      const probe = (url: string, more = {}) =>
        call("/api/remote/probe", "POST", {
          protocol: "xyz",
          url,
          proxy: true,
          ...rules,
          layerId: securedId,
          ...more,
        });
      const asked = await probe(other.base + path);
      expect(asked.status).toBe(400);
      expect(asked.json.error).toBe("secret_needed");
      expect((await probe(other.base + path, { secret: SECRET })).json.probe.ok).toBe(true);
      expect((await probe(`${upstream.base}${path}?v=2`)).json.probe.ok).toBe(true);
      other.seen.length = 0;

      const patch = (changes: unknown) => call(`/api/layers/${securedId}/remote`, "PATCH", changes);
      expect((await patch({ url: other.base + path })).json.error).toBe("secret_needed");
      expect(other.seen).toEqual([]);
      // Without a rule that uses it, it is gone with the address.
      const moved = await patch({
        url: `${other.base}/raster/{z}/{x}/{y}.png`,
        headerRules: [],
        queryRules: [],
      });
      expect(moved.status).toBe(200);
      expect(moved.json.removed).toEqual(["secret"]);
      expect(moved.json.layer.remote).toMatchObject({ hasSecret: false, secretUpdatedAt: null });
      expect(JSON.stringify(other.seen)).not.toContain(SECRET);
      const back = await patch({ url: upstream.base + path, ...rules, secret: SECRET });
      expect(back.json.layer.remote.hasSecret).toBe(true);
      expect(back.json.removed).toEqual([]);
    } finally {
      await new Promise((r) => other.server.close(r));
    }
  });

  it("switches the proxy off, removing rules and the secret, and says so", async () => {
    const off = await call(`/api/layers/${securedId}/remote`, "PATCH", { proxy: false });
    expect(off.status).toBe(200);
    expectDocumented("updateRemoteSource", 200, off.json);
    expect(off.json.removed).toEqual(["headerRules", "queryRules", "secret"]);
    expect(off.json.layer.remote).toMatchObject({
      proxy: false,
      headerRules: [],
      queryRules: [],
      hasSecret: false,
    });
    // The upstream now refuses kartaCMS: an unproxied layer only warns.
    expect(off.json.warnings).toEqual([
      "Test connection failed: That server refused the request (403). It may want a key or a password. The layer is saved anyway.",
    ]);
    const rules = await call(`/api/layers/${securedId}/remote`, "PATCH", {
      queryRules: [{ name: "a", value: "b" }],
    });
    expect(rules.json.error).toBe("proxy_required");
    // Back on, with a new secret.
    const on = await call(`/api/layers/${securedId}/remote`, "PATCH", {
      proxy: true,
      headerRules: [{ name: "X-Api-Key", value: "{secret}" }],
      queryRules: [{ name: "key", value: "{secret}" }],
      secret: SECRET,
    });
    expect(on.status).toBe(200);
    expect(on.json.layer.remote.hasSecret).toBe(true);
  });

  it("refuses a change of kind", async () => {
    const res = await call(`/api/layers/${rasterId}/remote`, "PATCH", {
      url: `${upstream.base}/vector/{z}/{x}/{y}.pbf`,
    });
    // An xyz layer stays raster: the vector tile fails its image check first.
    expect(res.status).toBe(400);
  });

  it("shows non-admins only the protocol and the proxy flag", async () => {
    await call(`/api/layers/${vectorId}`, "PATCH", { visibility: "public" });
    await call(`/api/layers/${securedId}`, "PATCH", { visibility: "public" });
    await eventually((s) => s.layersById.get(securedId)?.visibility === "public");
    const list = await call("/api/layers", "GET", undefined, "viewer");
    expect(list.status).toBe(200);
    expectDocumented("listLayers", 200, list.json);
    expectDocumented("listLayers", 200, (await call("/api/layers")).json);
    const secured = list.json.layers.find((l: { id: string }) => l.id === securedId);
    expect(secured?.remote).toEqual({ protocol: "xyz", proxy: true });
    const one = await call(`/api/layers/${securedId}`, "GET", undefined, "viewer");
    expectDocumented("getLayer", 200, one.json);
    expect(one.json.layer.remote).toEqual({ protocol: "xyz", proxy: true });
  });

  it("loads remote layers into the catalog, with the ciphertext apart", async () => {
    const s = await eventually((s) => s.remoteSecrets.has(securedId));
    expect(s.layersById.get(rasterId)?.remote).toMatchObject({ protocol: "xyz", proxy: true });
    const secured = s.layersById.get(securedId);
    expect(secured?.remote).toMatchObject({ hasSecret: true });
    expect(JSON.stringify(secured)).not.toContain(SECRET);
    expect(s.remoteSecrets.get(securedId)).toBeInstanceOf(Buffer);
    expect(s.defaultStyles.get(rasterId)?.layers[0]?.type).toBe("raster");
  });

  it("assembles a map with a raster remote layer and a vector one", async () => {
    const created = await call("/api/maps", "POST", {
      title: "Remote map",
      layerIds: [rasterId, vectorId],
    });
    expect(created.status).toBe(201);
    const slug = created.json.map.slug;
    await eventually((s) => s.mapsBySlug.get(slug)?.layers.length === 2);
    const token = (await tokens.issue({ sub: ownerId, teams: [], admin: true })).token;
    const res = await app.request(`/pub/maps/${slug}/style.json?token=${token}`);
    const text = await res.text();
    bodies.push(text);
    expect(res.status).toBe(200);
    const style = JSON.parse(text) as StyleSpecification;
    expect(style.sources["karta:aerial"]).toEqual({
      type: "raster",
      tiles: [`${APP}/pub/layers/aerial/tiles/{z}/{x}/{y}?map=${slug}&token=${token}`],
      tileSize: 256,
      minzoom: 0,
      maxzoom: 18,
      attribution: "© Aerial",
    });
    expect(style.sources["karta:streets"]).toEqual({
      type: "vector",
      url: `${upstream.base}/tiles.json`,
    });
    expect(style.layers.map((l) => l.id)).toEqual([
      "karta:aerial:raster",
      "karta:streets:fill-roads",
      "karta:streets:line-roads",
      "karta:streets:circle-roads",
      "karta:streets:fill-water",
      "karta:streets:line-water",
      "karta:streets:circle-water",
    ]);
    expect(style.layers[0]).not.toHaveProperty("source-layer");
    expect(style.layers[1]).toMatchObject({ source: "karta:streets", "source-layer": "roads" });

    // The layer's own style, for the proxied secured layer.
    const own = await app.request(`/pub/layers/secured/style.json?token=${token}`);
    const ownText = await own.text();
    bodies.push(ownText);
    expect(own.status).toBe(200);
    expect(JSON.parse(ownText).sources["karta:secured"].tiles[0]).toContain(
      `${APP}/pub/layers/secured/tiles/{z}/{x}/{y}`,
    );
  });

  it("validates raster and remote vector styles", async () => {
    const raster = await call(`/api/layers/${rasterId}/styles`, "POST", {
      name: "Dim",
      spec: { layers: [{ id: "r", type: "raster", paint: { "raster-brightness-max": 0.5 } }] },
    });
    expect(raster.status).toBe(201);
    const badRaster = await call(`/api/layers/${rasterId}/styles`, "POST", {
      name: "Fill",
      spec: { layers: [{ id: "f", type: "fill" }] },
    });
    expect(badRaster.status).toBe(422);
    const vector = await call(`/api/layers/${vectorId}/styles`, "POST", {
      name: "Rivers",
      spec: { layers: [{ id: "l", type: "line", "source-layer": "rivers" }] },
    });
    expect(vector.status).toBe(422);
    const okVector = await call(`/api/layers/${vectorId}/styles`, "POST", {
      name: "Water",
      spec: { layers: [{ id: "l", type: "line", "source-layer": "water" }] },
    });
    expect(okVector.status).toBe(201);
    const fresh = await call(`/api/layers/${rasterId}/styles`, "POST", { name: "Fresh" });
    expect(fresh.json.style.spec.layers[0].type).toBe("raster");
  });

  it("leaves remote layers out of /ogc", async () => {
    const token = (await tokens.issue({ sub: ownerId, teams: [], admin: true })).token;
    const res = await app.request(`/ogc/collections?token=${token}`);
    const body = (await res.json()) as { collections: { id: string }[] };
    expect(res.status).toBe(200);
    expect(body.collections.map((c) => c.id)).toEqual([]);
    expect((await app.request(`/ogc/collections/aerial?token=${token}`)).status).toBe(404);
    expect(
      (await app.request(`/ogc/collections/aerial/tiles/WebMercatorQuad/0/0/0?token=${token}`))
        .status,
    ).toBe(404);
  });

  it("never sends the secret or its ciphertext in any response", async () => {
    // Every layer response once more, as admin and viewer.
    await call("/api/layers");
    await call("/api/layers", "GET", undefined, "viewer");
    for (const id of [rasterId, vectorId, securedId]) {
      await call(`/api/layers/${id}`);
      await call(`/api/layers/${id}/styles`);
    }
    const { rows } = await testDb.query(
      "superuser",
      "select secret_ciphertext from karta.remote_sources where layer_id = $1",
      [securedId],
    );
    const cipher = rows[0]?.secret_ciphertext as Buffer;
    expect(cipher.byteLength).toBeGreaterThan(0);
    const needles = [SECRET, cipher.toString("base64"), cipher.toString("hex")];
    expect(bodies.length).toBeGreaterThan(20);
    for (const body of bodies) {
      for (const needle of needles) expect(body).not.toContain(needle);
    }
  });
});
