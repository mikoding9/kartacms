/**
 * The remote-layer proxy (D-092): one tile of a proxied remote layer, fetched
 * upstream through the proxy fetcher (or read from a remote PMTiles file by
 * range) and shaped into the response kartaCMS sends.
 *
 * Only the content type, ETag and max-age of the upstream response are used;
 * no other upstream header reaches the client. Errors are generic: never the
 * upstream URL, host or secret (D-093). The log gets the layer id and an
 * error code, nothing else.
 */
import { createHash } from "node:crypto";
import zlib from "node:zlib";
import { OutboundError, type SafeFetcher } from "../net/types.js";
import { type SecretBox, SecretDecryptError } from "../secrets.js";
import { gzipTile } from "../tiles/gzip.js";
import {
  type ArchiveReader,
  acceptsGzip,
  Compression,
  DirectoryTooLargeError,
  decompress,
  type PmtilesHeader,
} from "../tiles/pmtiles.js";
import { remoteArchive, remotePmtilesSource } from "./pmtiles-source.js";
import {
  UpstreamRequestError,
  type UpstreamSource,
  upstreamFileRequest,
  upstreamRequest,
} from "./upstream.js";

export type RemoteKind = "raster" | "vector";

/** Content types accepted from upstream, by kind (D-092). */
export const RASTER_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);
export const VECTOR_TYPES: ReadonlySet<string> = new Set([
  "application/vnd.mapbox-vector-tile",
  "application/x-protobuf",
  "application/octet-stream",
]);
export const MVT = "application/vnd.mapbox-vector-tile";
/** The longest upstream max-age passed on (D-092). */
export const MAX_AGE_CAP = 86_400;

/** PMTiles tile types the proxy serves, by header code. */
const PMTILES_TYPES: Record<number, { kind: RemoteKind; contentType: string }> = {
  1: { kind: "vector", contentType: MVT },
  2: { kind: "raster", contentType: "image/png" },
  3: { kind: "raster", contentType: "image/jpeg" },
  4: { kind: "raster", contentType: "image/webp" },
};

/** What the route sends. `body` is the tile, or the error JSON. */
export interface ProxyResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array | { error: string; message: string } | null;
}

export interface ProxyTileRequest {
  layer: { id: string; kind: RemoteKind; updatedAt: Date };
  remote: UpstreamSource;
  /** The stored ciphertext, from the catalog snapshot's `remoteSecrets`. */
  secretCiphertext: Uint8Array | undefined;
  z: number;
  x: number;
  y: number;
  ifNoneMatch?: string | undefined;
  acceptEncoding?: string | undefined;
  /** `isPublicRead`: public caching, and no Vary on Authorization. */
  publicRead: boolean;
}

export interface RemoteProxyDeps {
  fetcher: Pick<SafeFetcher, "fetch">;
  secrets: Pick<SecretBox, "decrypt">;
  /** The PMTiles reader shared with published builds (its `archives`). */
  pmtiles: ArchiveReader;
  log?: ((message: string) => void) | undefined;
  /** Bounds of a vector body that arrives gzipped without Content-Encoding. */
  maxBytes: number;
  now?: (() => number) | undefined;
}

export interface RemoteProxy {
  tile(request: ProxyTileRequest): Promise<ProxyResponse>;
}

// ---------------------------------------------------------------------------
// Response mapping (pure, unit-tested)

const mediaType = (value: string | null | undefined): string =>
  (value ?? "").split(";")[0]?.trim().toLowerCase() ?? "";

/** An ETag as RFC 9110 writes it, else undefined. */
function validEtag(value: string | null): string | undefined {
  const v = value?.trim();
  return v && v.length <= 200 && /^(W\/)?"[\x21\x23-\x7e]*"$/.test(v) ? v : undefined;
}

/** A weak ETag from the bytes. */
export function bytesEtag(bytes: Uint8Array): string {
  return `W/"${createHash("sha256").update(bytes).digest("base64url").slice(0, 27)}"`;
}

/** RFC 9110 §13.1.2: If-None-Match uses the weak comparison. */
export function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const strip = (t: string) => t.trim().replace(/^W\//, "");
  return header.split(",").some((t) => t.trim() === "*" || strip(t) === strip(etag));
}

/**
 * Cache-Control from the upstream's: its max-age capped at a day, `no-store`
 * kept, `no-cache` when it says nothing usable (D-092). `public` only for a
 * public read.
 */
export function proxyCacheControl(upstream: string | null, publicRead: boolean): string {
  const scope = publicRead ? "public" : "private";
  const directives = (upstream ?? "")
    .toLowerCase()
    .split(",")
    .map((d) => d.trim());
  if (directives.includes("no-store")) return `${scope}, no-store`;
  if (directives.includes("no-cache")) return `${scope}, no-cache`;
  const maxAge = directives.find((d) => /^max-age\s*=\s*"?\d+"?$/.test(d));
  if (maxAge) {
    const seconds = Number(maxAge.replace(/\D/g, ""));
    if (Number.isFinite(seconds)) return `${scope}, max-age=${Math.min(seconds, MAX_AGE_CAP)}`;
  }
  return `${scope}, no-cache`;
}

function baseHeaders(publicRead: boolean, extraVary: string[] = []): Record<string, string> {
  const vary = [...(publicRead ? [] : ["Authorization"]), ...extraVary];
  return {
    // Someone else's bytes from our own origin, which the pages' policy trusts for scripts (D-182).
    "X-Content-Type-Options": "nosniff",
    ...(vary.length ? { Vary: vary.join(", ") } : {}),
  };
}

/** The empty answer for a tile upstream does not have: 204 vector, 404 raster. */
export function missingTile(kind: RemoteKind, publicRead: boolean): ProxyResponse {
  const headers = {
    ...baseHeaders(publicRead),
    "Cache-Control": `${publicRead ? "public" : "private"}, no-cache`,
  };
  return kind === "vector"
    ? { status: 204, headers, body: null }
    : {
        status: 404,
        headers,
        body: { error: "tile_not_found", message: "The remote server has no such tile." },
      };
}

/** An upstream failure in the existing `{error, message}` shape, without details. */
export function failure(code: "timeout" | "busy" | "upstream"): ProxyResponse {
  const headers: Record<string, string> = { "Cache-Control": "no-store" };
  if (code === "timeout") {
    return {
      status: 504,
      headers,
      body: { error: "upstream_timeout", message: "The remote server did not answer in time." },
    };
  }
  if (code === "busy") {
    return {
      status: 503,
      headers: { ...headers, "Retry-After": "1" },
      body: { error: "upstream_busy", message: "The remote server is busy; try again." },
    };
  }
  return {
    status: 502,
    headers,
    body: { error: "upstream_error", message: "The remote server could not be read." },
  };
}

/**
 * The response for a 2xx upstream tile: content type checked against the
 * kind, ETag (upstream's or a hash), If-None-Match, Cache-Control. Undefined
 * when the content type does not fit (the caller answers 502).
 */
export function mapUpstreamTile(
  kind: RemoteKind,
  upstream: { headers: Headers; body: Uint8Array },
  options: { publicRead: boolean; ifNoneMatch?: string | undefined },
): ProxyResponse | undefined {
  if (upstream.body.byteLength === 0) return missingTile(kind, options.publicRead);
  const type = mediaType(upstream.headers.get("content-type"));
  const allowed = kind === "raster" ? RASTER_TYPES : VECTOR_TYPES;
  if (!allowed.has(type)) return undefined;
  const etag = validEtag(upstream.headers.get("etag")) ?? bytesEtag(upstream.body);
  const headers: Record<string, string> = {
    ...baseHeaders(options.publicRead, kind === "vector" ? ["Accept-Encoding"] : []),
    ETag: etag,
    "Cache-Control": proxyCacheControl(upstream.headers.get("cache-control"), options.publicRead),
  };
  if (matchesIfNoneMatch(options.ifNoneMatch, etag)) return { status: 304, headers, body: null };
  return {
    status: 200,
    headers: { ...headers, "Content-Type": kind === "vector" ? MVT : type },
    body: upstream.body,
  };
}

// ---------------------------------------------------------------------------
// The proxy

const isGzip = (b: Uint8Array) => b.byteLength >= 2 && b[0] === 0x1f && b[1] === 0x8b;

export function createRemoteProxy(deps: RemoteProxyDeps): RemoteProxy {
  const log = deps.log ?? ((m: string) => console.warn(`[karta-app] ${m}`));
  const now = deps.now ?? Date.now;

  /** Logs the layer id and a code only: never a URL, header or secret. */
  function fail(layerId: string, err: unknown): ProxyResponse {
    if (err instanceof OutboundError) {
      log(`Remote layer ${layerId}: upstream ${err.code}${err.status ? ` ${err.status}` : ""}.`);
      if (err.code === "timeout") return failure("timeout");
      if (err.code === "busy") return failure("busy");
      return failure("upstream");
    }
    if (err instanceof SecretDecryptError) {
      log(
        `Remote layer ${layerId}: the proxy secret cannot be decrypted with the configured keys.`,
      );
    } else if (err instanceof UpstreamRequestError) {
      log(`Remote layer ${layerId}: ${err.code}.`);
    } else if (err instanceof DirectoryTooLargeError) {
      log(
        `Remote layer ${layerId}: the PMTiles file's directory is too large (over ${err.maxBytes / 1024 ** 2} MB).`,
      );
    } else {
      log(`Remote layer ${layerId}: the upstream response could not be used.`);
    }
    return failure("upstream");
  }

  /** A vector body gzipped without Content-Encoding is decompressed, within the byte cap. */
  function plainVector(body: Uint8Array): Uint8Array {
    if (!isGzip(body)) return body;
    try {
      return new Uint8Array(zlib.gunzipSync(body, { maxOutputLength: deps.maxBytes }));
    } catch {
      throw new OutboundError("bad_body", "The tile could not be decompressed.");
    }
  }

  async function templated(req: ProxyTileRequest, secret: string | null): Promise<ProxyResponse> {
    const { url, headers } = upstreamRequest(req.remote, secret, req.z, req.x, req.y);
    let res: { headers: Headers; body: Uint8Array };
    try {
      res = await deps.fetcher.fetch(url, {
        headers,
        sameOriginOnly: secret !== null,
        accept: req.layer.kind === "vector" ? [...VECTOR_TYPES].join(", ") : "image/*",
      });
    } catch (err) {
      // A tile the server does not have is not a failure.
      if (err instanceof OutboundError && err.code === "bad_status" && err.status === 404) {
        return missingTile(req.layer.kind, req.publicRead);
      }
      throw err;
    }
    const body = req.layer.kind === "vector" ? plainVector(res.body) : res.body;
    const mapped = mapUpstreamTile(
      req.layer.kind,
      { headers: res.headers, body },
      { publicRead: req.publicRead, ifNoneMatch: req.ifNoneMatch },
    );
    if (!mapped) throw new OutboundError("bad_body", "The content type does not fit the layer.");
    const { ETag: etag } = mapped.headers;
    if (req.layer.kind !== "vector" || !(mapped.body instanceof Uint8Array) || !etag) return mapped;
    const sent = await gzipTile(mapped.body, etag, req.acceptEncoding);
    return { ...mapped, headers: { ...mapped.headers, ...sent.headers }, body: sent.bytes };
  }

  async function pmtiles(req: ProxyTileRequest, secret: string | null): Promise<ProxyResponse> {
    const request = upstreamFileRequest(req.remote, secret);
    const source = remotePmtilesSource(deps.fetcher, request, { sameOriginOnly: secret !== null });
    const archive = remoteArchive(req.layer.id, req.remote.urlTemplate, req.layer.updatedAt, now());
    const header: PmtilesHeader = await deps.pmtiles.header(source, archive);
    const type = PMTILES_TYPES[header.tileType];
    if (!type || type.kind !== req.layer.kind) {
      throw new OutboundError("bad_body", "The file's tile type does not fit the layer.");
    }
    const tile = await deps.pmtiles.tile(source, archive, req.z, req.x, req.y);
    if (!tile || tile.bytes.byteLength === 0) return missingTile(req.layer.kind, req.publicRead);

    const etag = bytesEtag(tile.bytes);
    const headers: Record<string, string> = {
      ...baseHeaders(req.publicRead, ["Accept-Encoding"]),
      ETag: etag,
      // A file has no per-tile caching headers: revalidate, cheap with the ETag.
      "Cache-Control": `${req.publicRead ? "public" : "private"}, no-cache`,
    };
    if (matchesIfNoneMatch(req.ifNoneMatch, etag)) return { status: 304, headers, body: null };
    headers["Content-Type"] = type.contentType;
    if (tile.compression === Compression.gzip && acceptsGzip(req.acceptEncoding)) {
      return {
        status: 200,
        headers: { ...headers, "Content-Encoding": "gzip" },
        body: tile.bytes,
      };
    }
    let bytes: Uint8Array;
    try {
      bytes = await decompress(tile.bytes, tile.compression, deps.maxBytes);
    } catch {
      throw new OutboundError("too_large", "The tile could not be decompressed within the limit.");
    }
    return { status: 200, headers, body: bytes };
  }

  return {
    async tile(req) {
      try {
        const secret = req.secretCiphertext
          ? deps.secrets.decrypt(Buffer.from(req.secretCiphertext))
          : null;
        return req.remote.protocol === "pmtiles"
          ? await pmtiles(req, secret)
          : await templated(req, secret);
      } catch (err) {
        return fail(req.layer.id, err);
      }
    },
  };
}
