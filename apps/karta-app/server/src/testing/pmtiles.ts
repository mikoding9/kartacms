/** PMTiles archives and a ranged object store, for tests of src/tiles/pmtiles.ts. */
import { gzipSync } from "node:zlib";
import type { GetResult, Storage } from "../storage/types.js";
import { Compression, HEADER_BYTES } from "../tiles/pmtiles.js";

interface Entry {
  tileId: number;
  offset: number;
  length: number;
  runLength: number;
}

function varints(values: number[]): number[] {
  const out: number[] = [];
  for (let v of values) {
    while (v >= 0x80) {
      out.push((v % 128) | 0x80);
      v = Math.floor(v / 128);
    }
    out.push(v);
  }
  return out;
}

function serializeDirectory(entries: Entry[]): Uint8Array {
  const values: number[] = [entries.length];
  let last = 0;
  for (const e of entries) {
    values.push(e.tileId - last);
    last = e.tileId;
  }
  for (const e of entries) values.push(e.runLength);
  for (const e of entries) values.push(e.length);
  entries.forEach((e, i) => {
    const prev = entries[i - 1];
    values.push(i > 0 && prev && e.offset === prev.offset + prev.length ? 0 : e.offset + 1);
  });
  return new Uint8Array(varints(values));
}

const compress = (bytes: Uint8Array, code: number) =>
  code === Compression.gzip ? new Uint8Array(gzipSync(bytes)) : bytes;

export interface ArchiveOptions {
  /** Tile bytes by tile id, as stored (already compressed if tileCompression says so). */
  tiles: Map<number, Uint8Array>;
  minZoom: number;
  maxZoom: number;
  tileCompression?: number;
  internalCompression?: number;
  /** Entries per leaf directory; leaves are used when there are more tiles than this. */
  leafSize?: number;
  /** The header's tile type: 1 MVT (the default), 2 png, 3 jpeg, 4 webp. */
  tileType?: number;
}

/** Writes a PMTiles v3 archive: header, root, metadata, leaves, tile data. */
export function buildArchive(options: ArchiveOptions): Uint8Array {
  const internal = options.internalCompression ?? Compression.gzip;
  const ids = [...options.tiles.keys()].sort((a, b) => a - b);
  const data: Uint8Array[] = [];
  let dataLength = 0;
  const entries: Entry[] = ids.map((tileId) => {
    const bytes = options.tiles.get(tileId) ?? new Uint8Array(0);
    const entry = { tileId, offset: dataLength, length: bytes.byteLength, runLength: 1 };
    data.push(bytes);
    dataLength += bytes.byteLength;
    return entry;
  });

  let root: Uint8Array;
  const leaves: Uint8Array[] = [];
  let leavesLength = 0;
  const leafSize = options.leafSize;
  if (leafSize && entries.length > leafSize) {
    const rootEntries: Entry[] = [];
    for (let i = 0; i < entries.length; i += leafSize) {
      const chunk = entries.slice(i, i + leafSize);
      const leaf = compress(serializeDirectory(chunk), internal);
      rootEntries.push({
        tileId: chunk[0]?.tileId ?? 0,
        offset: leavesLength,
        length: leaf.byteLength,
        runLength: 0,
      });
      leaves.push(leaf);
      leavesLength += leaf.byteLength;
    }
    root = compress(serializeDirectory(rootEntries), internal);
  } else {
    root = compress(serializeDirectory(entries), internal);
  }
  const metadata = new TextEncoder().encode("{}");

  const rootOffset = HEADER_BYTES;
  const metadataOffset = rootOffset + root.byteLength;
  const leafOffset = metadataOffset + metadata.byteLength;
  const dataOffset = leafOffset + leavesLength;
  const total = dataOffset + dataLength;

  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  out.set(new TextEncoder().encode("PMTiles"), 0);
  out[7] = 3;
  const u64 = (at: number, v: number) => view.setBigUint64(at, BigInt(v), true);
  u64(8, rootOffset);
  u64(16, root.byteLength);
  u64(24, metadataOffset);
  u64(32, metadata.byteLength);
  u64(40, leafOffset);
  u64(48, leavesLength);
  u64(56, dataOffset);
  u64(64, dataLength);
  u64(72, entries.length);
  u64(80, entries.length);
  u64(88, entries.length);
  view.setUint8(96, 1);
  view.setUint8(97, internal);
  view.setUint8(98, options.tileCompression ?? Compression.none);
  view.setUint8(99, options.tileType ?? 1);
  view.setUint8(100, options.minZoom);
  view.setUint8(101, options.maxZoom);
  view.setInt32(102, -180e7, true);
  view.setInt32(106, -85e7, true);
  view.setInt32(110, 180e7, true);
  view.setInt32(114, 85e7, true);
  view.setUint8(118, options.minZoom);
  out.set(root, rootOffset);
  out.set(metadata, metadataOffset);
  let at = leafOffset;
  for (const leaf of leaves) {
    out.set(leaf, at);
    at += leaf.byteLength;
  }
  at = dataOffset;
  for (const d of data) {
    out.set(d, at);
    at += d.byteLength;
  }
  return out;
}

/** The storage module's `get` over objects in memory, honouring ranges; counts reads. */
export function rangedStore(
  objects: Map<string, Uint8Array>,
): Pick<Storage, "get"> & { reads: { key: string; start: number; end: number }[] } {
  const reads: { key: string; start: number; end: number }[] = [];
  return {
    reads,
    async get(key, options): Promise<GetResult | null> {
      const all = objects.get(key);
      if (!all) return null;
      const start = options?.range?.start ?? 0;
      const end = Math.min(options?.range?.end ?? all.byteLength - 1, all.byteLength - 1);
      reads.push({ key, start, end });
      const bytes = all.slice(start, end + 1);
      return {
        status: options?.range ? 206 : 200,
        etag: "etag",
        contentLength: bytes.byteLength,
        contentRange: options?.range ? `bytes ${start}-${end}/${all.byteLength}` : undefined,
        contentType: undefined,
        body: new Response(bytes).body as ReadableStream<Uint8Array>,
        bytes: async () => bytes,
      };
    },
  };
}
