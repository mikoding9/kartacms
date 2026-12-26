import { randomBytes } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { OutboundError, type SafeFetchInit, type SafeResponse } from "../net/types.js";
import { createSecretBox } from "../secrets.js";
import { buildArchive } from "../testing/pmtiles.js";
import {
  Compression,
  createArchiveReader,
  type RangeSource,
  zxyToTileId,
} from "../tiles/pmtiles.js";
import { remoteArchive } from "./pmtiles-source.js";
import {
  bytesEtag,
  createRemoteProxy,
  MAX_AGE_CAP,
  mapUpstreamTile,
  type ProxyTileRequest,
  proxyCacheControl,
} from "./proxy.js";
import type { UpstreamSource } from "./upstream.js";

const SECRET = "the-plain-secret-0042";
const box = createSecretBox({ key: randomBytes(32) });
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const MVT_BYTES = new Uint8Array([0x1a, 0x02, 0x08, 0x01]);

const headers = (h: Record<string, string>) => new Headers(h);

describe("proxyCacheControl", () => {
  it("passes max-age, capped at a day, as public or private", () => {
    expect(proxyCacheControl("public, max-age=600", true)).toBe("public, max-age=600");
    expect(proxyCacheControl("max-age=600", false)).toBe("private, max-age=600");
    expect(proxyCacheControl("max-age=99999999", true)).toBe(`public, max-age=${MAX_AGE_CAP}`);
    expect(proxyCacheControl("s-maxage=60", true)).toBe("public, no-cache");
  });

  it("revalidates when the upstream says nothing usable, and keeps no-store", () => {
    expect(proxyCacheControl(null, true)).toBe("public, no-cache");
    expect(proxyCacheControl("", false)).toBe("private, no-cache");
    expect(proxyCacheControl("max-age=abc", true)).toBe("public, no-cache");
    expect(proxyCacheControl("no-cache, max-age=60", true)).toBe("public, no-cache");
    expect(proxyCacheControl("no-store", false)).toBe("private, no-store");
    // Never `public` for a private read, whatever upstream says.
    expect(proxyCacheControl("public, max-age=60", false)).toBe("private, max-age=60");
  });
});

describe("mapUpstreamTile", () => {
  const opts = { publicRead: false };

  it("serves a raster tile with its own type and ETag, and passes nothing else", () => {
    const res = mapUpstreamTile(
      "raster",
      {
        headers: headers({
          "content-type": "image/png; charset=binary",
          etag: '"abc"',
          "cache-control": "max-age=60",
          "set-cookie": "session=1",
          server: "upstream/1.0",
          "x-upstream-url": "https://hidden.example",
        }),
        body: PNG,
      },
      opts,
    );
    expect(res).toEqual({
      status: 200,
      headers: {
        "Content-Type": "image/png",
        "X-Content-Type-Options": "nosniff",
        ETag: '"abc"',
        "Cache-Control": "private, max-age=60",
        Vary: "Authorization",
      },
      body: PNG,
    });
  });

  it("serves any accepted vector type as MVT, public without Vary: Authorization", () => {
    for (const type of ["application/x-protobuf", "application/octet-stream"]) {
      const res = mapUpstreamTile(
        "vector",
        { headers: headers({ "content-type": type }), body: MVT_BYTES },
        { publicRead: true },
      );
      expect(res?.headers).toEqual({
        "Content-Type": "application/vnd.mapbox-vector-tile",
        "X-Content-Type-Options": "nosniff",
        ETag: bytesEtag(MVT_BYTES),
        "Cache-Control": "public, no-cache",
        Vary: "Accept-Encoding",
      });
    }
  });

  it("refuses a content type that does not fit the kind", () => {
    const cases: ["raster" | "vector", string][] = [
      ["raster", "text/html"],
      ["raster", "application/json"],
      ["raster", "image/svg+xml"],
      ["raster", ""],
      ["vector", "image/png"],
      ["vector", "text/xml"],
    ];
    for (const [kind, type] of cases) {
      expect(
        mapUpstreamTile(kind, { headers: headers({ "content-type": type }), body: PNG }, opts),
        `${kind} ${type}`,
      ).toBeUndefined();
    }
  });

  it("hashes the bytes when the upstream ETag is missing or malformed, and answers 304", () => {
    const res = mapUpstreamTile(
      "raster",
      { headers: headers({ "content-type": "image/png", etag: "no quotes" }), body: PNG },
      opts,
    );
    expect(res?.headers.ETag).toBe(bytesEtag(PNG));
    const again = mapUpstreamTile(
      "raster",
      { headers: headers({ "content-type": "image/png" }), body: PNG },
      { publicRead: false, ifNoneMatch: bytesEtag(PNG).slice(2) },
    );
    expect(again?.status).toBe(304);
    expect(again?.body).toBeNull();
  });

  it("answers an empty tile as 204 vector or 404 raster", () => {
    const empty = new Uint8Array(0);
    expect(
      mapUpstreamTile(
        "vector",
        { headers: headers({ "content-type": "text/html" }), body: empty },
        opts,
      )?.status,
    ).toBe(204);
    expect(
      mapUpstreamTile(
        "raster",
        { headers: headers({ "content-type": "image/png" }), body: empty },
        opts,
      )?.status,
    ).toBe(404);
  });
});

// ---------------------------------------------------------------------------

interface Call {
  url: string;
  init: SafeFetchInit | undefined;
}

function fakeFetcher(answer: (url: string, init?: SafeFetchInit) => SafeResponse | Error) {
  const calls: Call[] = [];
  return {
    calls,
    fetcher: {
      async fetch(url: string, init?: SafeFetchInit): Promise<SafeResponse> {
        calls.push({ url, init });
        const a = answer(url, init);
        if (a instanceof Error) throw a;
        return a;
      },
    },
  };
}

const ok = (body: Uint8Array, h: Record<string, string>): SafeResponse => ({
  url: "x",
  status: 200,
  headers: headers(h),
  body,
});

const remote = (over: Partial<UpstreamSource> = {}): UpstreamSource => ({
  protocol: "xyz",
  urlTemplate: "https://upstream.example/{z}/{x}/{y}.png",
  options: {},
  headerRules: [{ name: "Authorization", value: "Bearer {secret}" }],
  queryRules: [{ name: "key", value: "{secret}" }],
  ...over,
});

const request = (over: Partial<ProxyTileRequest> = {}): ProxyTileRequest => ({
  layer: { id: "layer-1", kind: "raster", updatedAt: new Date(0) },
  remote: remote(),
  secretCiphertext: box.encrypt(SECRET),
  z: 3,
  x: 2,
  y: 1,
  publicRead: false,
  ...over,
});

function proxyWith(answer: Parameters<typeof fakeFetcher>[0], logs: string[] = []) {
  const { calls, fetcher } = fakeFetcher(answer);
  const proxy = createRemoteProxy({
    fetcher,
    secrets: box,
    pmtiles: createArchiveReader({ cacheBytes: 1024 * 1024 }),
    maxBytes: 1024 * 1024,
    log: (m) => logs.push(m),
  });
  return { calls, proxy };
}

/** Everything a client or the log could see, as one string. */
function visible(res: unknown, logs: string[]): string {
  return (
    JSON.stringify(res, (_k, v) => (v instanceof Uint8Array ? `bytes:${v.length}` : v)) +
    logs.join("\n")
  );
}

describe("createRemoteProxy", () => {
  it("gzips a large vector tile that came uncompressed (D-218)", async () => {
    const body = new Uint8Array(5000).fill(7);
    const { proxy } = proxyWith(() =>
      ok(body, { "content-type": "application/x-protobuf", etag: '"up"' }),
    );
    const vector = { layer: { id: "v", kind: "vector" as const, updatedAt: new Date(0) } };
    const res = await proxy.tile(request({ ...vector, acceptEncoding: "gzip" }));
    expect(res.headers).toMatchObject({ "Content-Encoding": "gzip", ETag: 'W/"up"' });
    expect(new Uint8Array(gunzipSync(res.body as Uint8Array))).toEqual(body);
    const plain = await proxy.tile(request(vector));
    expect(plain.headers["Content-Encoding"]).toBeUndefined();
    expect(plain.body).toEqual(body);
  });

  it("fetches the tile with the secret applied upstream only", async () => {
    const logs: string[] = [];
    const { calls, proxy } = proxyWith(() => ok(PNG, { "content-type": "image/png" }), logs);
    const res = await proxy.tile(request());
    expect(res.status).toBe(200);
    expect(res.body).toEqual(PNG);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`https://upstream.example/3/2/1.png?key=${SECRET}`);
    expect(calls[0]?.init?.headers).toEqual({ authorization: `Bearer ${SECRET}` });
    expect(visible(res, logs)).not.toContain(SECRET);
  });

  it("maps a missing upstream tile to 204 vector and 404 raster", async () => {
    const { proxy } = proxyWith(
      () => new OutboundError("bad_status", "The server answered with status 404.", 404),
    );
    expect((await proxy.tile(request())).status).toBe(404);
    expect(
      (await proxy.tile(request({ layer: { id: "v", kind: "vector", updatedAt: new Date(0) } })))
        .status,
    ).toBe(204);
  });

  it("maps failures to 504, 503 and 502 with generic messages, logging only id and code", async () => {
    const cases: [OutboundError, number][] = [
      [new OutboundError("timeout", "The request timed out."), 504],
      [new OutboundError("busy", "busy"), 503],
      [new OutboundError("bad_status", "The server answered with status 500.", 500), 502],
      [new OutboundError("blocked_address", "blocked"), 502],
      [new OutboundError("too_large", "big"), 502],
      [new OutboundError("network", "The request failed (ECONNREFUSED)."), 502],
    ];
    for (const [err, status] of cases) {
      const logs: string[] = [];
      const { proxy } = proxyWith(() => err, logs);
      const res = await proxy.tile(request());
      expect(res.status, err.code).toBe(status);
      if (status === 503) expect(res.headers["Retry-After"]).toBe("1");
      const text = visible(res, logs);
      expect(text).not.toContain("upstream.example");
      expect(text).not.toContain(SECRET);
      expect(logs).toEqual([
        expect.stringMatching(/^Remote layer layer-1: upstream [a-z_]+( \d+)?\.$/),
      ]);
    }
  });

  it("answers 502 for a content type that does not fit", async () => {
    const { proxy } = proxyWith(() => ok(PNG, { "content-type": "text/html" }));
    expect((await proxy.tile(request())).status).toBe(502);
  });

  it("answers 502 without fetching when the secret is missing or cannot be decrypted", async () => {
    const logs: string[] = [];
    const { calls, proxy } = proxyWith(() => ok(PNG, { "content-type": "image/png" }), logs);
    expect((await proxy.tile(request({ secretCiphertext: undefined }))).status).toBe(502);
    const foreign = createSecretBox({ key: randomBytes(32) }).encrypt(SECRET);
    const res = await proxy.tile(request({ secretCiphertext: foreign }));
    expect(res.status).toBe(502);
    expect(calls).toHaveLength(0);
    expect(logs.join("\n")).toMatch(/layer-1: secret_missing/);
    expect(logs.join("\n")).toMatch(/layer-1: the proxy secret cannot be decrypted/);
    expect(visible(res, logs)).not.toContain(SECRET);
  });

  it("never sends the secret of an https address over http (D-223)", async () => {
    const logs: string[] = [];
    const { calls, proxy } = proxyWith(() => ok(PNG, { "content-type": "image/png" }), logs);
    const older = {
      url: "https://upstream.example/tiles.json",
      urlTemplate: "http://upstream.example/{z}/{x}/{y}.png",
    };
    expect((await proxy.tile(request({ remote: remote(older) }))).status).toBe(502);
    expect(calls).toHaveLength(0);
    expect(logs).toEqual(["Remote layer layer-1: secret_over_http."]);
    const plain = remote({ ...older, headerRules: [], queryRules: [] });
    expect((await proxy.tile(request({ remote: plain }))).status).toBe(200);
    const both = remote({ ...older, url: "http://upstream.example/tiles.json" });
    expect((await proxy.tile(request({ remote: both }))).status).toBe(200);
  });

  it("gunzips a vector tile sent gzipped without Content-Encoding", async () => {
    const { proxy } = proxyWith(() =>
      ok(new Uint8Array(gzipSync(MVT_BYTES)), { "content-type": "application/x-protobuf" }),
    );
    const res = await proxy.tile(
      request({ layer: { id: "v", kind: "vector", updatedAt: new Date(0) } }),
    );
    expect(res.status).toBe(200);
    expect(res.body).toEqual(MVT_BYTES);
  });
});

// ---------------------------------------------------------------------------

describe("remote PMTiles through the proxy", () => {
  const tileId = zxyToTileId(2, 1, 1);
  const mvtArchive = buildArchive({
    tiles: new Map([[tileId, new Uint8Array(gzipSync(MVT_BYTES))]]),
    minZoom: 0,
    maxZoom: 4,
    tileCompression: Compression.gzip,
  });

  /** A fake upstream file that honours ranges, recording them. */
  function fileFetcher(file: Uint8Array) {
    return fakeFetcher((_url, init) => {
      const r = init?.range;
      if (!r) return new Error("no range");
      return {
        url: "x",
        status: 206,
        headers: headers({}),
        body: file.subarray(r.offset, r.offset + r.length),
      };
    });
  }

  function pmtilesProxy(file: Uint8Array, logs: string[] = []) {
    const { calls, fetcher } = fileFetcher(file);
    const reader = createArchiveReader({ cacheBytes: 1024 * 1024 });
    const proxy = createRemoteProxy({
      fetcher,
      secrets: box,
      pmtiles: reader,
      maxBytes: 1024 * 1024,
      log: (m) => logs.push(m),
    });
    return { calls, proxy, reader };
  }

  const pmRequest = (over: Partial<ProxyTileRequest> = {}) =>
    request({
      layer: { id: "pm", kind: "vector", updatedAt: new Date(0) },
      remote: remote({
        protocol: "pmtiles",
        urlTemplate: "https://files.example/world.pmtiles",
        headerRules: [{ name: "X-Key", value: "{secret}" }],
        queryRules: [],
      }),
      z: 2,
      x: 1,
      y: 1,
      ...over,
    });

  it("reads the tile by range, with the rules applied to every read", async () => {
    const { calls, proxy } = pmtilesProxy(mvtArchive);
    const res = await proxy.tile(pmRequest());
    expect(res.status).toBe(200);
    expect(res.headers["Content-Type"]).toBe("application/vnd.mapbox-vector-tile");
    expect(res.body).toEqual(MVT_BYTES);
    expect(res.headers.Vary).toBe("Authorization, Accept-Encoding");
    expect(calls.length).toBe(2); // header + root, then the tile
    for (const c of calls) {
      expect(c.url).toBe("https://files.example/world.pmtiles");
      expect(c.init?.headers).toEqual({ "x-key": SECRET });
      expect(c.init?.range).toBeDefined();
    }
    // The header is cached: one more read for the next tile.
    await proxy.tile(pmRequest({ acceptEncoding: "gzip" }));
    expect(calls.length).toBe(3);
  });

  it("sends gzip as stored to clients that accept it", async () => {
    const { proxy } = pmtilesProxy(mvtArchive);
    const res = await proxy.tile(pmRequest({ acceptEncoding: "gzip, br" }));
    expect(res.headers["Content-Encoding"]).toBe("gzip");
    expect(res.body).toEqual(new Uint8Array(gzipSync(MVT_BYTES)));
  });

  it("answers 204 for a tile the file lacks, and 304 for a known ETag", async () => {
    const { proxy } = pmtilesProxy(mvtArchive);
    expect((await proxy.tile(pmRequest({ z: 2, x: 0, y: 0 }))).status).toBe(204);
    const first = await proxy.tile(pmRequest());
    const etag = first.headers.ETag;
    expect(etag).toMatch(/^W\/"/);
    expect((await proxy.tile(pmRequest({ ifNoneMatch: etag }))).status).toBe(304);
  });

  it("refuses a file whose tile type does not fit the layer", async () => {
    const { proxy } = pmtilesProxy(mvtArchive);
    const res = await proxy.tile(
      pmRequest({ layer: { id: "pm", kind: "raster", updatedAt: new Date(0) } }),
    );
    expect(res.status).toBe(502);
  });

  it("serves raster tiles of a PNG archive", async () => {
    const png = buildArchive({ tiles: new Map([[tileId, PNG]]), minZoom: 0, maxZoom: 4 });
    png[99] = 2; // tile type: PNG
    const { proxy } = pmtilesProxy(png);
    const res = await proxy.tile(
      pmRequest({ layer: { id: "pm-png", kind: "raster", updatedAt: new Date(0) } }),
    );
    expect(res.status).toBe(200);
    expect(res.headers["Content-Type"]).toBe("image/png");
    expect(res.body).toEqual(PNG);
  });

  it("reads no directory over its limit, and says so in the log (D-223)", async () => {
    const said = "Remote layer pm: the PMTiles file's directory is too large (over 4 MB).";
    // By the length that the header gives: nothing more is read.
    const long = mvtArchive.slice();
    new DataView(long.buffer).setBigUint64(16, 5n * 1024n * 1024n, true);
    // Small in the file, large once decompressed.
    const packed = gzipSync(new Uint8Array(5 * 1024 * 1024));
    const bomb = new Uint8Array(127 + packed.byteLength);
    bomb.set(mvtArchive.subarray(0, 127));
    bomb.set(packed, 127);
    const v = new DataView(bomb.buffer);
    v.setBigUint64(8, 127n, true);
    v.setBigUint64(16, BigInt(packed.byteLength), true);
    v.setUint8(97, 2);
    for (const file of [long, bomb]) {
      const logs: string[] = [];
      const { calls, proxy, reader } = pmtilesProxy(file, logs);
      expect((await proxy.tile(pmRequest())).status).toBe(502);
      expect(logs).toEqual([said]);
      expect(calls).toHaveLength(1);
      expect(reader.cache.bytes).toBe(0);
    }
  });

  it("answers 502 for something that is not a PMTiles file", async () => {
    const { proxy } = pmtilesProxy(new Uint8Array(500).fill(7));
    expect((await proxy.tile(pmRequest())).status).toBe(502);
  });

  it("keys the cache by layer, URL, edit time and a time bucket", () => {
    const a = remoteArchive("l", "https://f.example/a.pmtiles", new Date(1), 0);
    expect(remoteArchive("l", "https://f.example/a.pmtiles", new Date(1), 1000)).toEqual(a);
    for (const other of [
      remoteArchive("m", "https://f.example/a.pmtiles", new Date(1), 0),
      remoteArchive("l", "https://f.example/b.pmtiles", new Date(1), 0),
      remoteArchive("l", "https://f.example/a.pmtiles", new Date(2), 0),
      remoteArchive("l", "https://f.example/a.pmtiles", new Date(1), 11 * 60_000),
    ]) {
      expect(other.etagKey).not.toBe(a.etagKey);
    }
    expect(a.etagKey).not.toContain("f.example");
  });
});

describe("the archive reader over a fake range source", () => {
  it("reads tiles and shares the cache between sources by identity", async () => {
    const tileId = zxyToTileId(1, 0, 1);
    const file = buildArchive({ tiles: new Map([[tileId, PNG]]), minZoom: 0, maxZoom: 2 });
    const reads: [string, number, number][] = [];
    const source: RangeSource = {
      async read(key, offset, length) {
        reads.push([key, offset, length]);
        return file.subarray(offset, offset + length);
      },
    };
    const reader = createArchiveReader({ cacheBytes: 1024 * 1024 });
    const ref = { key: "the-key", etagKey: "id-1" };
    expect((await reader.header(source, ref)).maxZoom).toBe(2);
    expect((await reader.tile(source, ref, 1, 0, 1))?.bytes).toEqual(PNG);
    expect(await reader.tile(source, ref, 1, 1, 1)).toBeNull();
    expect(await reader.tile(source, ref, 3, 0, 0)).toBeNull();
    expect(reads.every(([key]) => key === "the-key")).toBe(true);
    expect(reads).toHaveLength(2); // the first read, then one tile
    // Another identity reads the header again.
    await reader.header(source, { key: "the-key", etagKey: "id-2" });
    expect(reads).toHaveLength(3);
  });
});
