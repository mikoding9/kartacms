/**
 * Mode 3 of docs/architecture/04-tile-request-flow.md: tiles of a published
 * layer, read by range from its current PMTiles build (D-079).
 *
 * A small PMTiles v3 reader over a range source: the 127-byte header, the
 * root and leaf directories (varint-encoded, compressed with the archive's
 * internal compression) and the tile bytes, each by a range GET. Headers and
 * decoded directories are kept in an LRU bounded in bytes
 * (`KARTA_PMTILES_CACHE_BYTES`); tile bytes are never cached. A build's key is
 * never reused (rule 7), so a cached directory never goes stale. The same
 * reader serves proxied remote PMTiles (D-092) through another source, with
 * a cache identity that changes when the layer is edited.
 *
 * Spec: https://github.com/protomaps/PMTiles/blob/main/spec/v3/spec.md
 */
import { promisify } from "node:util";
import { brotliDecompress, gunzip, zstdDecompress } from "node:zlib";
import type { CachedBuild, CachedLayer } from "../catalog/cache.js";
import type { Storage } from "../storage/types.js";
import { ifNoneMatchTags, matchesIfNoneMatch } from "./etag.js";
import type { TileResult } from "./types.js";

const gunzipAsync = promisify(gunzip);
const brotliAsync = promisify(brotliDecompress);
const zstdAsync = promisify(zstdDecompress);

export const HEADER_BYTES = 127;
/** The first read: the header and, as the spec places it, the root directory. */
const FIRST_READ_BYTES = 16_384;
/** Root plus at most three levels of leaves (spec: clients may stop there). */
const MAX_DEPTH = 4;

/** PMTiles compression codes. */
export const Compression = { unknown: 0, none: 1, gzip: 2, brotli: 3, zstd: 4 } as const;
export type CompressionCode = (typeof Compression)[keyof typeof Compression];

export interface PmtilesHeader {
  rootDirectoryOffset: number;
  rootDirectoryLength: number;
  metadataOffset: number;
  metadataLength: number;
  leafDirectoryOffset: number;
  leafDirectoryLength: number;
  tileDataOffset: number;
  tileDataLength: number;
  addressedTiles: number;
  tileEntries: number;
  tileContents: number;
  clustered: boolean;
  internalCompression: number;
  tileCompression: number;
  /** 1 = MVT. */
  tileType: number;
  minZoom: number;
  maxZoom: number;
  /** [west, south, east, north] in WGS84 degrees. */
  bounds: [number, number, number, number];
  centerZoom: number;
  center: [number, number];
}

/** A directory as four parallel arrays: tile id, offset, length, run length. */
export interface Directory {
  tileIds: Float64Array;
  offsets: Float64Array;
  lengths: Float64Array;
  runLengths: Float64Array;
}

/** Bytes a decoded directory holds in memory: what the LRU counts. */
export function directoryBytes(dir: Directory): number {
  return (
    dir.tileIds.byteLength +
    dir.offsets.byteLength +
    dir.lengths.byteLength +
    dir.runLengths.byteLength
  );
}

/** A little-endian unsigned 64-bit integer, exact up to 2^53. */
function u64(view: DataView, at: number): number {
  const value = view.getBigUint64(at, true);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("PMTiles offset too large");
  return Number(value);
}

/** Parses the 127-byte v3 header. Throws on anything else. */
export function parseHeader(bytes: Uint8Array): PmtilesHeader {
  if (bytes.byteLength < HEADER_BYTES) throw new Error("PMTiles header is truncated");
  const magic = new TextDecoder().decode(bytes.subarray(0, 7));
  if (magic !== "PMTiles") throw new Error("Not a PMTiles archive");
  if (bytes[7] !== 3) throw new Error(`Unsupported PMTiles version ${bytes[7]}`);
  const v = new DataView(bytes.buffer, bytes.byteOffset, HEADER_BYTES);
  const e7 = (at: number) => v.getInt32(at, true) / 1e7;
  return {
    rootDirectoryOffset: u64(v, 8),
    rootDirectoryLength: u64(v, 16),
    metadataOffset: u64(v, 24),
    metadataLength: u64(v, 32),
    leafDirectoryOffset: u64(v, 40),
    leafDirectoryLength: u64(v, 48),
    tileDataOffset: u64(v, 56),
    tileDataLength: u64(v, 64),
    addressedTiles: u64(v, 72),
    tileEntries: u64(v, 80),
    tileContents: u64(v, 88),
    clustered: v.getUint8(96) === 1,
    internalCompression: v.getUint8(97),
    tileCompression: v.getUint8(98),
    tileType: v.getUint8(99),
    minZoom: v.getUint8(100),
    maxZoom: v.getUint8(101),
    bounds: [e7(102), e7(106), e7(110), e7(114)],
    centerZoom: v.getUint8(118),
    center: [e7(119), e7(123)],
  };
}

/** Reads unsigned LEB128 varints, exact up to 2^53. */
class VarintReader {
  at = 0;
  constructor(private readonly bytes: Uint8Array) {}
  next(): number {
    let value = 0;
    let scale = 1;
    for (let i = 0; i < 8; i++) {
      const b = this.bytes[this.at++];
      if (b === undefined) throw new Error("PMTiles directory is truncated");
      value += (b & 0x7f) * scale;
      if (b < 0x80) return value;
      scale *= 128;
    }
    throw new Error("PMTiles varint is too long");
  }
}

/** Decodes an uncompressed directory. */
export function decodeDirectory(bytes: Uint8Array): Directory {
  const r = new VarintReader(bytes);
  const n = r.next();
  // Each entry takes at least 4 bytes; a larger count is corrupt.
  if (n * 4 > bytes.byteLength) throw new Error("PMTiles directory is corrupt");
  const dir: Directory = {
    tileIds: new Float64Array(n),
    offsets: new Float64Array(n),
    lengths: new Float64Array(n),
    runLengths: new Float64Array(n),
  };
  let last = 0;
  for (let i = 0; i < n; i++) {
    last += r.next();
    dir.tileIds[i] = last;
  }
  for (let i = 0; i < n; i++) dir.runLengths[i] = r.next();
  for (let i = 0; i < n; i++) dir.lengths[i] = r.next();
  for (let i = 0; i < n; i++) {
    const v = r.next();
    // 0 after the first entry: right after the previous entry's bytes.
    dir.offsets[i] =
      v === 0 && i > 0 ? (dir.offsets[i - 1] ?? 0) + (dir.lengths[i - 1] ?? 0) : v - 1;
  }
  return dir;
}

/**
 * The entry that holds a tile id: an exact match, a run that covers it, or a
 * leaf directory pointer (run length 0) before it. -1: no such entry.
 */
export function findEntry(dir: Directory, tileId: number): number {
  let lo = 0;
  let hi = dir.tileIds.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const id = dir.tileIds[mid] ?? 0;
    if (tileId > id) lo = mid + 1;
    else if (tileId < id) hi = mid - 1;
    else return mid;
  }
  if (hi >= 0) {
    const run = dir.runLengths[hi] ?? 0;
    if (run === 0 || tileId - (dir.tileIds[hi] ?? 0) < run) return hi;
  }
  return -1;
}

/** The PMTiles tile id: tiles of lower zooms first, then the Hilbert index. */
export function zxyToTileId(z: number, x: number, y: number): number {
  if (!Number.isInteger(z) || z < 0 || z > 26) throw new RangeError(`Zoom ${z} out of range`);
  const n = 2 ** z;
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= n || y >= n) {
    throw new RangeError(`Tile ${z}/${x}/${y} out of range`);
  }
  const acc = (4 ** z - 1) / 3;
  let tx = x;
  let ty = y;
  let d = 0;
  for (let s = n / 2; s >= 1; s /= 2) {
    const rx = (tx & s) > 0 ? 1 : 0;
    const ry = (ty & s) > 0 ? 1 : 0;
    d += s * s * ((3 * rx) ^ ry);
    if (ry === 0) {
      if (rx === 1) {
        tx = s - 1 - tx;
        ty = s - 1 - ty;
      }
      [tx, ty] = [ty, tx];
    }
  }
  return acc + d;
}

/** A directory over its archive's limit. */
export class DirectoryTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super("PMTiles directory is too large");
    this.name = "DirectoryTooLargeError";
  }
}

/** Decoded directories larger than this are refused: a bound on decompression bombs. */
const MAX_DIRECTORY_BYTES = 64 * 1024 * 1024;

/**
 * Decompresses bytes stored with a PMTiles compression code. `maxOutputLength`
 * bounds the result (a remote file may be hostile, D-092); beyond it, it throws.
 */
export async function decompress(
  bytes: Uint8Array,
  code: number,
  maxOutputLength?: number,
): Promise<Uint8Array> {
  const opts = maxOutputLength !== undefined ? { maxOutputLength } : {};
  switch (code) {
    case Compression.unknown:
    case Compression.none:
      return bytes;
    case Compression.gzip:
      return new Uint8Array(await gunzipAsync(bytes, opts));
    case Compression.brotli:
      return new Uint8Array(await brotliAsync(bytes, opts));
    case Compression.zstd:
      return new Uint8Array(await zstdAsync(bytes, opts));
    default:
      throw new Error(`Unknown PMTiles compression ${code}`);
  }
}

/** Least recently used, bounded by the sizes its entries are given. */
export class ByteLru<V> {
  private readonly entries = new Map<string, { value: V; size: number }>();
  private total = 0;

  constructor(readonly maxBytes: number) {}

  /** Bytes held now. */
  get bytes(): number {
    return this.total;
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    // Re-insert: a Map iterates in insertion order, oldest first.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  /** Stores the value unless it alone is over the bound; evicts the oldest to fit. */
  set(key: string, value: V, size: number): void {
    const old = this.entries.get(key);
    if (old) {
      this.entries.delete(key);
      this.total -= old.size;
    }
    if (size > this.maxBytes) return;
    this.entries.set(key, { value, size });
    this.total += size;
    for (const [k, e] of this.entries) {
      if (this.total <= this.maxBytes) break;
      this.entries.delete(k);
      this.total -= e.size;
    }
  }
}

/** One tile as read from an archive, still in the archive's tile compression. */
export interface ArchiveTile {
  bytes: Uint8Array;
  compression: number;
}

/**
 * Where an archive's bytes come from: storage for published builds, the
 * proxy fetcher for remote PMTiles (D-092). `key` is the archive's `key`.
 */
export interface RangeSource {
  read(key: string, offset: number, length: number): Promise<Uint8Array>;
}

/**
 * One archive: `key` is what the source reads; `etagKey` identifies its
 * contents for the header and directory cache, so it must change whenever the
 * file may have (a build id never does, rule 7).
 */
export interface ArchiveRef {
  key: string;
  etagKey: string;
  /** For a file from elsewhere: no directory over this is read or decompressed (D-223). */
  maxDirectoryBytes?: number;
}

/** Reads any PMTiles archive from any range source, with one shared cache. */
export interface ArchiveReader {
  header(source: RangeSource, archive: ArchiveRef): Promise<PmtilesHeader>;
  /** The tile's bytes as stored; null when the archive has no such tile. */
  tile(
    source: RangeSource,
    archive: ArchiveRef,
    z: number,
    x: number,
    y: number,
  ): Promise<ArchiveTile | null>;
  /** The header and directory cache, for tests and metrics. */
  readonly cache: ByteLru<unknown>;
}

/** Published builds, read from storage. */
export interface PmtilesReader {
  header(build: CachedBuild): Promise<PmtilesHeader>;
  /** The tile's bytes as stored; null when the archive has no such tile. */
  tile(build: CachedBuild, z: number, x: number, y: number): Promise<ArchiveTile | null>;
  /** The header and directory cache, for tests and metrics. */
  readonly cache: ByteLru<unknown>;
  /** The same reader and cache, for other sources (remote PMTiles). */
  readonly archives: ArchiveReader;
}

/** Bytes counted for a cached header: its fields, roughly. */
const HEADER_COST = 256;

/**
 * A reader over range sources. `cacheBytes` bounds the decoded headers and
 * directories it keeps (D-079); concurrent reads of the same directory share
 * one request.
 */
export function createArchiveReader(options: { cacheBytes: number }): ArchiveReader {
  const cache = new ByteLru<unknown>(options.cacheBytes);
  const pending = new Map<string, Promise<unknown>>();

  async function read(
    source: RangeSource,
    archive: ArchiveRef,
    offset: number,
    length: number,
  ): Promise<Uint8Array> {
    if (length <= 0) return new Uint8Array(0);
    return source.read(archive.key, offset, length);
  }

  /** Cached, and shared while in flight. */
  async function cached<V>(key: string, load: () => Promise<{ value: V; size: number }>) {
    const hit = cache.get(key) as V | undefined;
    if (hit !== undefined) return hit;
    let p = pending.get(key) as Promise<V> | undefined;
    if (!p) {
      p = (async () => {
        try {
          const { value, size } = await load();
          cache.set(key, value, size);
          return value;
        } finally {
          pending.delete(key);
        }
      })();
      pending.set(key, p);
    }
    return p;
  }

  async function directory(
    source: RangeSource,
    archive: ArchiveRef,
    header: PmtilesHeader,
    offset: number,
    length: number,
    first?: Uint8Array,
  ): Promise<Directory> {
    const max = archive.maxDirectoryBytes ?? MAX_DIRECTORY_BYTES;
    return cached(`${archive.etagKey}:${offset}`, async () => {
      if (length > max) throw new DirectoryTooLargeError(max);
      const raw =
        first && offset + length <= first.byteLength
          ? first.subarray(offset, offset + length)
          : await read(source, archive, offset, length);
      const plain = await decompress(raw, header.internalCompression, max).catch((e: unknown) => {
        const tooLarge = (e as { code?: unknown }).code === "ERR_BUFFER_TOO_LARGE";
        throw tooLarge ? new DirectoryTooLargeError(max) : e;
      });
      const dir = decodeDirectory(plain);
      return { value: dir, size: directoryBytes(dir) };
    });
  }

  /** The header, reading the root directory in the same request when it is cold. */
  async function header(source: RangeSource, archive: ArchiveRef): Promise<PmtilesHeader> {
    return cached(archive.etagKey, async () => {
      const first = await read(source, archive, 0, FIRST_READ_BYTES);
      const h = parseHeader(first);
      // Warm the root directory from the same bytes.
      await directory(source, archive, h, h.rootDirectoryOffset, h.rootDirectoryLength, first);
      return { value: h, size: HEADER_COST };
    });
  }

  return {
    cache,
    header,
    async tile(source, archive, z, x, y) {
      const h = await header(source, archive);
      if (z < h.minZoom || z > h.maxZoom) return null;
      const tileId = zxyToTileId(z, x, y);
      let offset = h.rootDirectoryOffset;
      let length = h.rootDirectoryLength;
      for (let depth = 0; depth < MAX_DEPTH; depth++) {
        const dir = await directory(source, archive, h, offset, length);
        const i = findEntry(dir, tileId);
        if (i < 0) return null;
        const entryOffset = dir.offsets[i] ?? 0;
        const entryLength = dir.lengths[i] ?? 0;
        if ((dir.runLengths[i] ?? 0) > 0) {
          const bytes = await read(source, archive, h.tileDataOffset + entryOffset, entryLength);
          return { bytes, compression: h.tileCompression };
        }
        offset = h.leafDirectoryOffset + entryOffset;
        length = entryLength;
      }
      throw new Error("PMTiles directories are nested too deep");
    },
  };
}

/** Range reads from the storage module; tolerates a store that answers 200 with the whole object. */
export function storageSource(storage: Pick<Storage, "get">): RangeSource {
  return {
    async read(key, offset, length) {
      const got = await storage.get(key, { range: { start: offset, end: offset + length - 1 } });
      if (!got) throw new Error(`The build file ${key} is missing from storage`);
      const bytes = await got.bytes();
      return got.status === 200 ? bytes.subarray(offset, offset + length) : bytes;
    },
  };
}

/**
 * A build's archive: its storage key, and its id as the cache identity (rule 7).
 * A raster build's archive is its display tiles, not the COG (D-102).
 */
export function buildArchiveRef(
  build: Pick<CachedBuild, "id" | "storageKey" | "format" | "tilesKey">,
): ArchiveRef {
  if (build.format === "cog") {
    if (!build.tilesKey) throw new Error(`Raster build ${build.id} has no display tiles`);
    return { key: build.tilesKey, etagKey: build.id };
  }
  return { key: build.storageKey, etagKey: build.id };
}

/** The reader for published builds, over the storage module (D-079). */
export function createPmtilesReader(
  storage: Pick<Storage, "get">,
  options: { cacheBytes: number },
): PmtilesReader {
  const archives = createArchiveReader(options);
  const source = storageSource(storage);
  return {
    cache: archives.cache,
    archives,
    header: (build) => archives.header(source, buildArchiveRef(build)),
    tile: (build, z, x, y) => archives.tile(source, buildArchiveRef(build), z, x, y),
  };
}

/** Whether an Accept-Encoding header accepts gzip (q > 0, or `*`). No header: no. */
export function acceptsGzip(header: string | undefined): boolean {
  if (!header) return false;
  let star: boolean | undefined;
  for (const part of header.split(",")) {
    const [coding = "", ...params] = part.split(";").map((s) => s.trim().toLowerCase());
    const q = params.find((p) => p.startsWith("q="));
    const accepted = q === undefined || Number(q.slice(2)) > 0;
    if (coding === "gzip" || coding === "x-gzip") return accepted;
    if (coding === "*") star = accepted;
  }
  return star ?? false;
}

/** The weak ETag of a published tile: the build and the tile id (D-079). */
export function publishedEtag(buildId: string, tileId: number): string {
  return `W/"${buildId}-${tileId}"`;
}

/**
 * Published tiles for the tile service. Undefined: no build in the catalog
 * (or a zoom outside it), which the route answers with 404. A match on
 * If-None-Match is answered without reading anything.
 */
export function publishedTiles(reader: PmtilesReader) {
  return async (
    layer: CachedLayer,
    z: number,
    x: number,
    y: number,
    ifNoneMatch?: string | undefined,
    acceptEncoding?: string | undefined,
  ): Promise<TileResult | undefined> => {
    const build = layer.build;
    if (build?.format !== "pmtiles") return undefined;
    if (z < build.minZoom || z > build.maxZoom) return undefined;
    const tileId = zxyToTileId(z, x, y);
    const etag = publishedEtag(build.id, tileId);
    // The If-None-Match tags are compared with W/ stripped (RFC 9110 §13.1.2).
    if (matchesIfNoneMatch(ifNoneMatchTags(ifNoneMatch), etag.slice(2))) {
      return { etag, bytes: new Uint8Array(0), notModified: true, build: build.id };
    }
    const tile = await reader.tile(build, z, x, y);
    if (!tile || tile.bytes.byteLength === 0) {
      return { etag, bytes: new Uint8Array(0), notModified: false, build: build.id };
    }
    if (tile.compression === Compression.gzip && acceptsGzip(acceptEncoding)) {
      return {
        etag,
        bytes: tile.bytes,
        notModified: false,
        build: build.id,
        contentEncoding: "gzip",
      };
    }
    const bytes = await decompress(tile.bytes, tile.compression);
    return { etag, bytes, notModified: false, build: build.id };
  };
}

/** Media types of PMTiles raster tile types (spec: 2 png, 3 jpeg, 4 webp, 5 avif). */
export const RASTER_TILE_TYPES: Readonly<Record<number, string>> = {
  2: "image/png",
  3: "image/jpeg",
  4: "image/webp",
  5: "image/avif",
};

/**
 * Raster tiles of an uploaded raster layer, read by range from its build's
 * display tiles (D-079, D-102). Undefined: no raster build, a zoom outside
 * it, or no such tile, which the routes answer with 404. A match on
 * If-None-Match is answered without reading anything. The content type comes
 * from the archive's header.
 */
export function rasterTiles(reader: PmtilesReader) {
  return async (
    layer: CachedLayer,
    z: number,
    x: number,
    y: number,
    ifNoneMatch?: string | undefined,
  ): Promise<TileResult | undefined> => {
    const build = layer.build;
    if (layer.kind !== "raster" || build?.format !== "cog" || !build.tilesKey) return undefined;
    if (z < build.minZoom || z > build.maxZoom) return undefined;
    const tileId = zxyToTileId(z, x, y);
    const etag = publishedEtag(build.id, tileId);
    if (matchesIfNoneMatch(ifNoneMatchTags(ifNoneMatch), etag.slice(2))) {
      return { etag, bytes: new Uint8Array(0), notModified: true, build: build.id };
    }
    const header = await reader.header(build);
    const contentType = RASTER_TILE_TYPES[header.tileType] ?? "application/octet-stream";
    const tile = await reader.tile(build, z, x, y);
    if (!tile || tile.bytes.byteLength === 0) return undefined;
    const bytes = await decompress(tile.bytes, tile.compression);
    return { etag, bytes, notModified: false, build: build.id, contentType };
  };
}

/** Reads a raster layer's tile; see rasterTiles. */
export type RasterTileReader = ReturnType<typeof rasterTiles>;
