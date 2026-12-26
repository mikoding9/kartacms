import { readFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { VectorTile } from "@mapbox/vector-tile";
import { PbfReader } from "pbf";
import { describe, expect, it } from "vitest";
import type { CachedBuild, CachedLayer } from "../catalog/cache.js";
import { buildArchive, rangedStore } from "../testing/pmtiles.js";
import {
  acceptsGzip,
  ByteLru,
  Compression,
  createPmtilesReader,
  decodeDirectory,
  directoryBytes,
  parseHeader,
  publishedEtag,
  publishedTiles,
  zxyToTileId,
} from "./pmtiles.js";

/**
 * Made by tippecanoe 2.79 in the dev worker container from three points
 * (Berlin, Paris, Rome; ids 1-3, a `name` property):
 * `tippecanoe -o places.pmtiles -l places -Z 1 -z 4 --force places.geojson`.
 * One tile per zoom: 1/1/0, 2/2/1, 3/4/2, 4/8/5 (z/x/y).
 */
const FIXTURE = new Uint8Array(readFileSync(new URL("./fixtures/places.pmtiles", import.meta.url)));
const KEY = "builds/layer/build-1.pmtiles";

const build = (over: Partial<CachedBuild> = {}): CachedBuild => ({
  id: "build-1",
  storageKey: KEY,
  format: "pmtiles",
  minZoom: 1,
  maxZoom: 4,
  bounds: null,
  ...over,
});

const layerWith = (b: CachedBuild | undefined): CachedLayer =>
  ({ id: "layer", slug: "places", mode: "published", build: b }) as CachedLayer;

function decode(bytes: Uint8Array) {
  return new VectorTile(new PbfReader(bytes));
}

describe("zxyToTileId", () => {
  it("numbers lower zooms first, then along the Hilbert curve", () => {
    expect(zxyToTileId(0, 0, 0)).toBe(0);
    expect(zxyToTileId(1, 0, 0)).toBe(1);
    expect(zxyToTileId(1, 0, 1)).toBe(2);
    expect(zxyToTileId(1, 1, 1)).toBe(3);
    expect(zxyToTileId(1, 1, 0)).toBe(4);
    expect(zxyToTileId(2, 0, 0)).toBe(5);
    expect(zxyToTileId(3, 7, 0)).toBe(84);
    // Every id of a zoom is used once.
    const ids = new Set<number>();
    for (let x = 0; x < 8; x++) for (let y = 0; y < 8; y++) ids.add(zxyToTileId(3, x, y));
    expect([...ids].sort((a, b) => a - b)).toEqual(Array.from({ length: 64 }, (_, i) => 21 + i));
    expect(() => zxyToTileId(2, 4, 0)).toThrow(RangeError);
  });
});

describe("the PMTiles reader on a tippecanoe archive", () => {
  it("parses the header", () => {
    const h = parseHeader(FIXTURE);
    expect(h).toMatchObject({
      minZoom: 1,
      maxZoom: 4,
      tileType: 1,
      tileCompression: Compression.gzip,
      internalCompression: Compression.gzip,
      clustered: true,
    });
    const [w, s, e, n] = h.bounds;
    expect(w).toBeCloseTo(2.35, 1);
    expect(s).toBeCloseTo(41.9, 1);
    expect(e).toBeCloseTo(13.4, 1);
    expect(n).toBeCloseTo(52.5, 1);
    expect(() => parseHeader(new Uint8Array(127))).toThrow(/Not a PMTiles/);
  });

  it("reads a tile with the header and root directory in one request", async () => {
    const store = rangedStore(new Map([[KEY, FIXTURE]]));
    const reader = createPmtilesReader(store, { cacheBytes: 1024 * 1024 });
    const tile = await reader.tile(build(), 4, 8, 5);
    expect(tile?.compression).toBe(Compression.gzip);
    const vt = decode(new Uint8Array(gunzipSync(tile?.bytes ?? new Uint8Array())));
    const layer = vt.layers.places;
    expect(layer?.length).toBe(3);
    const names = Array.from({ length: layer?.length ?? 0 }, (_, i) => layer?.feature(i));
    expect(names.map((f) => f?.properties.name).sort()).toEqual(["Berlin", "Paris", "Rome"]);
    expect(names.map((f) => f?.id).sort()).toEqual([1, 2, 3]);
    // One read for the header and root, one for the tile.
    expect(store.reads).toHaveLength(2);
    expect(store.reads[0]).toMatchObject({ start: 0 });

    // Warm: only the tile is read.
    for (const [z, x, y] of [
      [1, 1, 0],
      [2, 2, 1],
      [3, 4, 2],
    ] as const) {
      expect(await reader.tile(build(), z, x, y)).not.toBeNull();
    }
    expect(store.reads).toHaveLength(5);
  });

  it("answers null for a tile the archive does not have, and outside its zooms", async () => {
    const reader = createPmtilesReader(rangedStore(new Map([[KEY, FIXTURE]])), {
      cacheBytes: 1024 * 1024,
    });
    expect(await reader.tile(build(), 4, 0, 0)).toBeNull();
    expect(await reader.tile(build(), 0, 0, 0)).toBeNull();
    expect(await reader.tile(build(), 5, 17, 10)).toBeNull();
  });

  it("fails when the build's file is missing", async () => {
    const reader = createPmtilesReader(rangedStore(new Map()), { cacheBytes: 1024 * 1024 });
    await expect(reader.tile(build(), 4, 8, 5)).rejects.toThrow(/missing from storage/);
  });
});

describe("the PMTiles reader on archives with leaf directories", () => {
  /** Every tile of zooms 0-4, its bytes the tile id as text. */
  function tiles(): Map<number, Uint8Array> {
    const map = new Map<number, Uint8Array>();
    for (let z = 0; z <= 4; z++) {
      for (let x = 0; x < 2 ** z; x++) {
        for (let y = 0; y < 2 ** z; y++) {
          // Leave a hole: 4/3/3 is absent.
          if (z === 4 && x === 3 && y === 3) continue;
          const id = zxyToTileId(z, x, y);
          map.set(id, new TextEncoder().encode(`tile ${id}`));
        }
      }
    }
    return map;
  }

  for (const internal of [Compression.none, Compression.gzip]) {
    it(`finds every tile through the leaves (internal compression ${internal})`, async () => {
      const archive = buildArchive({
        tiles: tiles(),
        minZoom: 0,
        maxZoom: 4,
        internalCompression: internal,
        leafSize: 50,
      });
      const root = parseHeader(archive);
      const rootDir = decodeDirectory(
        internal === Compression.gzip
          ? new Uint8Array(
              gunzipSync(
                archive.subarray(
                  root.rootDirectoryOffset,
                  root.rootDirectoryOffset + root.rootDirectoryLength,
                ),
              ),
            )
          : archive.subarray(
              root.rootDirectoryOffset,
              root.rootDirectoryOffset + root.rootDirectoryLength,
            ),
      );
      // The root holds only leaf pointers.
      expect([...rootDir.runLengths].every((r) => r === 0)).toBe(true);
      expect(rootDir.tileIds.length).toBe(Math.ceil(340 / 50));

      const store = rangedStore(new Map([[KEY, archive]]));
      const reader = createPmtilesReader(store, { cacheBytes: 1024 * 1024 });
      const b = build({ minZoom: 0 });
      for (let z = 0; z <= 4; z++) {
        for (let x = 0; x < 2 ** z; x++) {
          for (let y = 0; y < 2 ** z; y++) {
            const tile = await reader.tile(b, z, x, y);
            if (z === 4 && x === 3 && y === 3) {
              expect(tile).toBeNull();
              continue;
            }
            expect(new TextDecoder().decode(tile?.bytes)).toBe(`tile ${zxyToTileId(z, x, y)}`);
          }
        }
      }
      // Each leaf is read once: the first read, 7 leaves, then the tiles.
      const leafReads = store.reads.length - 1 - 340;
      expect(leafReads).toBe(7);
    });
  }
});

describe("decodeDirectory", () => {
  it("refuses a count that its bytes cannot hold (D-223)", () => {
    const bytes = new Uint8Array(100);
    bytes[0] = 26; // Four bytes an entry: 99 bytes hold 24.
    expect(() => decodeDirectory(bytes)).toThrow("PMTiles directory is corrupt");
  });
});

describe("ByteLru and the reader's cache bound", () => {
  it("evicts the least recently used to stay within its bytes", () => {
    const lru = new ByteLru<string>(100);
    lru.set("a", "A", 40);
    lru.set("b", "B", 40);
    expect(lru.get("a")).toBe("A"); // a is now the most recent.
    lru.set("c", "C", 40);
    expect(lru.get("b")).toBeUndefined();
    expect(lru.get("a")).toBe("A");
    expect(lru.get("c")).toBe("C");
    expect(lru.bytes).toBe(80);
    // Too large on its own: not kept.
    lru.set("huge", "H", 101);
    expect(lru.get("huge")).toBeUndefined();
    expect(lru.bytes).toBe(80);
    // Replacing a key counts its new size only.
    lru.set("a", "A2", 10);
    expect(lru.bytes).toBe(50);
  });

  it("keeps the decoded directories of many builds within the bound", async () => {
    const objects = new Map<string, Uint8Array>();
    const archive = buildArchive({
      tiles: new Map(
        Array.from(
          { length: 200 },
          (_, i) => [i, new Uint8Array([i % 256])] as [number, Uint8Array],
        ),
      ),
      minZoom: 0,
      maxZoom: 6,
    });
    const builds = Array.from({ length: 20 }, (_, i) =>
      build({ id: `b${i}`, storageKey: `builds/l/b${i}.pmtiles`, minZoom: 0, maxZoom: 6 }),
    );
    for (const b of builds) objects.set(b.storageKey, archive);
    const dirSize = directoryBytes(
      decodeDirectory(
        new Uint8Array(
          gunzipSync(
            archive.subarray(
              parseHeader(archive).rootDirectoryOffset,
              parseHeader(archive).rootDirectoryOffset + parseHeader(archive).rootDirectoryLength,
            ),
          ),
        ),
      ),
    );
    expect(dirSize).toBe(200 * 32);
    const bound = 3 * (dirSize + 256);
    const store = rangedStore(objects);
    const reader = createPmtilesReader(store, { cacheBytes: bound });
    for (const b of builds) expect(await reader.tile(b, 0, 0, 0)).not.toBeNull();
    expect(reader.cache.bytes).toBeLessThanOrEqual(bound);
    expect(reader.cache.size).toBeGreaterThan(0);
    // The most recent build is still cached: its next tile is one read.
    const before = store.reads.length;
    await reader.tile(builds[19] as CachedBuild, 1, 0, 0);
    expect(store.reads.length - before).toBe(1);
    // The first was evicted: header and root are read again.
    const again = store.reads.length;
    await reader.tile(builds[0] as CachedBuild, 1, 0, 0);
    expect(store.reads.length - again).toBe(2);
  });
});

describe("published tiles", () => {
  const store = () => rangedStore(new Map([[KEY, FIXTURE]]));

  it("sends gzip as stored to clients that accept it, gunzipped to others", async () => {
    const s = store();
    const tiles = publishedTiles(createPmtilesReader(s, { cacheBytes: 1024 * 1024 }));
    const layer = layerWith(build());
    const gz = await tiles(layer, 4, 8, 5, undefined, "gzip, deflate, br");
    expect(gz?.contentEncoding).toBe("gzip");
    expect(gz?.build).toBe("build-1");
    const plain = await tiles(layer, 4, 8, 5, undefined, undefined);
    expect(plain?.contentEncoding).toBeUndefined();
    expect(plain?.bytes).toEqual(new Uint8Array(gunzipSync(gz?.bytes ?? new Uint8Array())));
    expect(decode(plain?.bytes ?? new Uint8Array()).layers.places?.length).toBe(3);
    const refused = await tiles(layer, 4, 8, 5, undefined, "gzip;q=0, identity");
    expect(refused?.contentEncoding).toBeUndefined();
  });

  it("sends uncompressed archives as they are", async () => {
    const archive = buildArchive({
      tiles: new Map([[0, new Uint8Array([1, 2, 3])]]),
      minZoom: 0,
      maxZoom: 0,
      tileCompression: Compression.none,
    });
    const tiles = publishedTiles(
      createPmtilesReader(rangedStore(new Map([[KEY, archive]])), { cacheBytes: 1024 * 1024 }),
    );
    const res = await tiles(
      layerWith(build({ minZoom: 0, maxZoom: 0 })),
      0,
      0,
      0,
      undefined,
      "gzip",
    );
    expect(res?.contentEncoding).toBeUndefined();
    expect(res?.bytes).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("gives a weak ETag from the build and the tile, and answers 304 without a read", async () => {
    const s = store();
    const tiles = publishedTiles(createPmtilesReader(s, { cacheBytes: 1024 * 1024 }));
    const layer = layerWith(build());
    const first = await tiles(layer, 4, 8, 5);
    const etag = publishedEtag("build-1", zxyToTileId(4, 8, 5));
    expect(first?.etag).toBe(etag);
    expect(etag).toMatch(/^W\/"build-1-\d+"$/);
    const reads = s.reads.length;
    for (const inm of [etag, etag.slice(2), `"other", ${etag}`, "*"]) {
      const res = await tiles(layer, 4, 8, 5, inm);
      expect(res).toMatchObject({ notModified: true, etag, build: "build-1" });
      expect(res?.bytes.byteLength).toBe(0);
    }
    expect(s.reads.length).toBe(reads);
    // A new build: the old ETag no longer matches.
    const rebuilt = await tiles(layerWith(build({ id: "build-2" })), 4, 8, 5, etag);
    expect(rebuilt?.notModified).toBe(false);
    expect(rebuilt?.etag).toBe(publishedEtag("build-2", zxyToTileId(4, 8, 5)));
  });

  it("answers an empty tile (204) for a tile the archive lacks, inside the zooms", async () => {
    const tiles = publishedTiles(createPmtilesReader(store(), { cacheBytes: 1024 * 1024 }));
    const res = await tiles(layerWith(build()), 4, 0, 0, undefined, "gzip");
    expect(res).toMatchObject({ notModified: false, build: "build-1" });
    expect(res?.bytes.byteLength).toBe(0);
  });

  it("answers nothing (404) outside the build's zooms or without a build", async () => {
    const s = store();
    const tiles = publishedTiles(createPmtilesReader(s, { cacheBytes: 1024 * 1024 }));
    expect(await tiles(layerWith(build()), 5, 17, 10)).toBeUndefined();
    expect(await tiles(layerWith(build()), 0, 0, 0)).toBeUndefined();
    expect(await tiles(layerWith(undefined), 4, 8, 5)).toBeUndefined();
    expect(s.reads).toHaveLength(0);
  });

  it("reads Accept-Encoding", () => {
    expect(acceptsGzip(undefined)).toBe(false);
    expect(acceptsGzip("")).toBe(false);
    expect(acceptsGzip("gzip")).toBe(true);
    expect(acceptsGzip("br, gzip;q=0.5")).toBe(true);
    expect(acceptsGzip("GZIP")).toBe(true);
    expect(acceptsGzip("gzip;q=0")).toBe(false);
    expect(acceptsGzip("*")).toBe(true);
    expect(acceptsGzip("*;q=0")).toBe(false);
    expect(acceptsGzip("identity")).toBe(false);
    expect(acceptsGzip("br, deflate")).toBe(false);
    // gzipSync output starts with the gzip magic number.
    expect(gzipSync(new Uint8Array([1]))[0]).toBe(0x1f);
  });
});
