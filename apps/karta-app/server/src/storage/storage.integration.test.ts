/**
 * The storage smoke test (D-056): s3mini against a real S3-compatible store
 * (RustFS in the Compose setup). Runs only with KARTA_TEST_STORAGE=true and
 * the KARTA_STORAGE_* settings and KARTA_PUBLIC_STORAGE_URL in the
 * environment. Everything it writes lives under uploads/smoke-<random>/, where
 * karta-app's limited key may do all of this (D-221), and is deleted at the end.
 * With KARTA_TEST_STORAGE_LIMITED=true the key must also be refused elsewhere.
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { contentDisposition, createStorage, StorageRefusedError } from "./storage.js";
import type { CheckedStorage } from "./types.js";

const env = process.env;
const enabled = env.KARTA_TEST_STORAGE === "true";
const MiB = 1024 * 1024;

function setting(name: string, fallback?: string): string {
  const value = env[name] ?? fallback;
  if (!value) throw new Error(`${name} is required for the storage smoke test`);
  return value;
}

/** Deterministic, non-repeating bytes, so a misplaced range is noticed. */
function pattern(size: number, seed: number): Uint8Array {
  const out = new Uint8Array(size);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < size; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

describe.skipIf(!enabled)("storage smoke test (integration)", () => {
  let storage: CheckedStorage;
  const run = `uploads/smoke-${randomBytes(6).toString("hex")}/`;
  const written = new Set<string>();
  const key = (name: string) => {
    written.add(run + name);
    return run + name;
  };
  const origin = (env.KARTA_STORAGE_CORS_ORIGINS ?? "http://localhost:5173").split(",")[0]?.trim();

  beforeAll(() => {
    const prefix = env.KARTA_STORAGE_PREFIX ?? "";
    storage = createStorage(
      {
        endpoint: setting("KARTA_STORAGE_ENDPOINT"),
        bucket: setting("KARTA_STORAGE_BUCKET"),
        prefix: prefix === "" || prefix.endsWith("/") ? prefix : `${prefix}/`,
        region: setting("KARTA_STORAGE_REGION", "us-east-1"),
        accessKey: setting("KARTA_STORAGE_ACCESS_KEY"),
        secretKey: setting("KARTA_STORAGE_SECRET_KEY"),
      },
      setting("KARTA_PUBLIC_STORAGE_URL"),
      { requestTimeoutMs: 30_000 },
    );
  });

  afterAll(async () => {
    if (!storage) return;
    for (const k of written) await storage.delete(k);
    for (const k of written) expect(await storage.head(k)).toBeNull();
  });

  it("the key may do what karta-app needs (D-221)", async () => {
    await storage.put(key("to-read.txt"), "x");
    expect(await storage.refusals()).toEqual([]);
  });

  it.skipIf(env.KARTA_TEST_STORAGE_LIMITED !== "true")(
    "a limited key can't change a build, also with an address it signs (D-221)",
    async () => {
      const build = "builds/smoke/smoke.pmtiles";
      await expect(storage.put(build, "x")).rejects.toThrow(StorageRefusedError);
      await expect(storage.delete(build)).rejects.toThrow(StorageRefusedError);
      const url = await storage.presignPut(build, { expiresIn: 300, size: 1 });
      expect((await fetch(url, { method: "PUT", body: "x" })).status).toBe(403);
      expect(await storage.head(build)).toBeNull();
    },
  );

  it("put, get, head and delete", async () => {
    const k = key("hello.txt");
    const put = await storage.put(k, "hello, storage", { contentType: "text/plain" });
    expect(put.etag).toMatch(/^[^"]+$/);

    const got = await storage.get(k);
    expect(got?.status).toBe(200);
    expect(got?.contentType).toBe("text/plain");
    expect(got?.etag).toBe(put.etag);
    expect(new TextDecoder().decode(await got?.bytes())).toBe("hello, storage");

    expect(await storage.head(k)).toEqual({ etag: put.etag, size: 14 });

    await storage.delete(k);
    expect(await storage.head(k)).toBeNull();
    expect(await storage.get(k)).toBeNull();
    // Deleting again is not an error.
    await storage.delete(k);
  });

  it("a compressible type comes back as stored: size, strong ETag, raw bytes (D-154)", async () => {
    // R2 gzips JSON for a client that accepts gzip, dropping Content-Length.
    const k = key("points.geojson");
    const text = JSON.stringify({ type: "FeatureCollection", features: [], pad: "x".repeat(4000) });
    const put = await storage.put(k, text, { contentType: "application/geo+json" });
    expect(await storage.head(k)).toEqual({ etag: put.etag, size: text.length });
    const got = await storage.get(k);
    expect(got?.etag).toBe(put.etag);
    expect(new TextDecoder().decode(await got?.bytes())).toBe(text);
    const part = await storage.get(k, { range: { start: 0, end: 9 } });
    expect(part?.status).toBe(206);
    expect(new TextDecoder().decode(await part?.bytes())).toBe(text.slice(0, 10));
  });

  it("range GET", async () => {
    const k = key("range.bin");
    const data = pattern(1000, 7);
    await storage.put(k, data);
    const got = await storage.get(k, { range: { start: 10, end: 19 } });
    expect(got?.status).toBe(206);
    expect(got?.contentRange).toBe("bytes 10-19/1000");
    const bytes = await got?.bytes();
    expect(bytes?.byteLength).toBe(10);
    expect(bytes).toEqual(data.subarray(10, 20));
  });

  it("multipart upload of 11 MiB in parts of 5, 5 and 1 MiB", async () => {
    const k = key("multipart.bin");
    const size = 11 * MiB;
    const data = pattern(size, 42);
    // Fed as uneven pieces, so the module has to re-cut them into parts.
    async function* pieces() {
      for (let at = 0; at < size; at += 3 * MiB + 7) yield data.subarray(at, at + 3 * MiB + 7);
    }
    const result = await storage.multipartUpload(k, pieces(), {
      partSize: 5 * MiB,
      contentType: "application/octet-stream",
    });
    expect(result.parts).toBe(3);
    expect(result.size).toBe(size);
    // S3 multipart ETags end in -<number of parts>.
    expect(result.etag).toMatch(/-3$/);

    const head = await storage.head(k);
    expect(head?.size).toBe(size);
    expect(head?.etag).toBe(result.etag);

    // Across the boundary between part 1 and part 2.
    const start = 5 * MiB - 100;
    const got = await storage.get(k, { range: { start, end: start + 199 } });
    expect(got?.status).toBe(206);
    expect(got?.contentRange).toBe(`bytes ${start}-${start + 199}/${size}`);
    expect(await got?.bytes()).toEqual(data.subarray(start, start + 200));
  });

  it("a failed multipart upload is aborted and leaves no object", async () => {
    const k = key("aborted.bin");
    async function* failing() {
      yield pattern(6 * MiB, 3);
      throw new Error("source failed");
    }
    await expect(storage.multipartUpload(k, failing(), { partSize: 5 * MiB })).rejects.toThrow(
      "source failed",
    );
    expect(await storage.head(k)).toBeNull();
  });

  it("pre-signed GET on the public storage URL, whole and ranged", async () => {
    const k = key("signed-get.bin");
    const data = pattern(4096, 11);
    await storage.put(k, data);
    const url = await storage.presignGet(k, { expiresIn: 300 });
    expect(url.startsWith(`${setting("KARTA_PUBLIC_STORAGE_URL").replace(/\/+$/, "")}/`)).toBe(
      true,
    );

    const whole = await fetch(url);
    expect(whole.status).toBe(200);
    expect(new Uint8Array(await whole.arrayBuffer())).toEqual(data);

    const ranged = await fetch(url, { headers: { Range: "bytes=100-199" } });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("content-range")).toBe("bytes 100-199/4096");
    expect(new Uint8Array(await ranged.arrayBuffer())).toEqual(data.subarray(100, 200));
  });

  it("pre-signed GET that names the file (D-100, D-101)", async () => {
    const k = key("export.csv");
    await storage.put(k, "id\n1\n", { contentType: "text/csv" });
    const filename = 'Straßen "neu" (1).csv';
    const url = await storage.presignGet(k, { expiresIn: 300, filename });
    const res = await fetch(url);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toBe(contentDisposition(filename));
    expect(await res.text()).toBe("id\n1\n");

    // The name is signed: changing it breaks the signature.
    const changed = new URL(url);
    changed.searchParams.set("response-content-disposition", "attachment; filename=x.exe");
    expect((await fetch(changed)).status).toBe(403);
  });

  it("pre-signed PUT on the public storage URL, with the signed content type", async () => {
    const k = key("signed-put.json");
    const body = JSON.stringify({ hello: "signed put" });
    const url = await storage.presignPut(k, {
      expiresIn: 300,
      contentType: "application/json",
      size: body.length,
    });
    const res = await fetch(url, {
      method: "PUT",
      body,
      headers: { "Content-Type": "application/json" },
    });
    expect(res.status).toBe(200);

    const got = await storage.get(k);
    expect(got?.contentType).toBe("application/json");
    expect(new TextDecoder().decode(await got?.bytes())).toBe(body);

    // A different content type than the one signed is refused.
    const other = await fetch(url, {
      method: "PUT",
      body,
      headers: { "Content-Type": "text/plain" },
    });
    expect(other.status).toBe(403);
  });

  it("refuses a body of another size than was signed, for a file and for a part (D-196)", async () => {
    const k = key("signed-size.bin");
    const send = async (url: string, bytes: number) =>
      (await fetch(url, { method: "PUT", body: pattern(bytes, 9) })).status;
    const url = await storage.presignPut(k, { expiresIn: 300, size: 1000 });
    expect(await send(url, 1001)).toBe(403);
    expect(await send(url, 999)).toBe(403);
    expect(await storage.head(k)).toBeNull();
    expect(await send(url, 1000)).toBe(200);
    // The address still works, but can't make the file larger.
    expect(await send(url, 5000)).toBe(403);
    expect(await storage.head(k)).toMatchObject({ size: 1000 });

    // Nor without saying the size.
    const chunks = new ReadableStream({
      start(controller) {
        controller.enqueue(pattern(5000, 10));
        controller.close();
      },
    });
    const chunked = await fetch(url, {
      method: "PUT",
      body: chunks,
      duplex: "half",
    } as RequestInit);
    expect(chunked.status).toBeGreaterThanOrEqual(400);
    expect(await storage.head(k)).toMatchObject({ size: 1000 });

    const uploadId = await storage.createMultipartUpload(k);
    const part = await storage.presignUploadPart(k, uploadId, 1, { expiresIn: 300, size: 2000 });
    expect(await send(part, 2001)).toBe(403);
    expect(await send(part, 2000)).toBe(200);
    await storage.abortMultipartUpload(k, uploadId);
  });

  it("refuses a tampered or expired pre-signed URL", async () => {
    const k = key("tamper.txt");
    await storage.put(k, "secret-ish");

    const url = new URL(await storage.presignGet(k, { expiresIn: 300 }));
    const sig = url.searchParams.get("X-Amz-Signature") ?? "";
    url.searchParams.set("X-Amz-Signature", (sig[0] === "0" ? "1" : "0") + sig.slice(1));
    expect((await fetch(url)).status).toBe(403);

    const otherKey = new URL(await storage.presignGet(k, { expiresIn: 300 }));
    otherKey.pathname = otherKey.pathname.replace(/tamper\.txt$/, "other.txt");
    expect((await fetch(otherKey)).status).toBe(403);

    // The host is signed: the same URL sent to the internal endpoint is refused
    // whenever that differs from the public storage URL.
    const internal = new URL(setting("KARTA_STORAGE_ENDPOINT"));
    const onInternal = new URL(await storage.presignGet(k, { expiresIn: 300 }));
    if (onInternal.host !== internal.host) {
      onInternal.host = internal.host;
      expect((await fetch(onInternal)).status).toBe(403);
    }

    const longer = new URL(await storage.presignGet(k, { expiresIn: 300 }));
    longer.searchParams.set("X-Amz-Expires", "3600");
    expect((await fetch(longer)).status).toBe(403);

    const expiring = await storage.presignGet(k, { expiresIn: 1 });
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect((await fetch(expiring)).status).toBe(403);
  });

  it("browser-style multipart upload: pre-signed part URLs, then complete", async () => {
    const k = key("browser-multipart.bin");
    const data = pattern(11 * MiB, 99);
    const uploadId = await storage.createMultipartUpload(k, {
      contentType: "application/octet-stream",
    });
    const parts: { partNumber: number; etag: string }[] = [];
    const partSize = 5 * MiB;
    // Uploaded out of order, as parallel browser uploads finish in any order.
    for (const partNumber of [3, 1, 2]) {
      const size = partNumber === 3 ? MiB : partSize;
      const url = await storage.presignUploadPart(k, uploadId, partNumber, {
        expiresIn: 300,
        size,
      });
      expect(new URL(url).host).toBe(new URL(setting("KARTA_PUBLIC_STORAGE_URL")).host);
      const start = (partNumber - 1) * partSize;
      const res = await fetch(url, {
        method: "PUT",
        body: data.subarray(start, Math.min(start + partSize, data.byteLength)),
        headers: { Origin: origin ?? "http://localhost:5173" },
      });
      expect(res.status).toBe(200);
      // The browser can read the ETag only if CORS exposes it.
      expect((res.headers.get("access-control-expose-headers") ?? "").toLowerCase()).toContain(
        "etag",
      );
      const etag = res.headers.get("etag");
      expect(etag).toBeTruthy();
      parts.push({ partNumber, etag: etag ?? "" });
    }
    const done = await storage.completeMultipartUpload(k, uploadId, parts);
    expect(done.etag).toMatch(/^[^"]+-3$/);

    expect(await storage.head(k)).toEqual({ etag: done.etag, size: data.byteLength });
    const got = await storage.get(k, { range: { start: 5 * MiB - 2, end: 5 * MiB + 1 } });
    expect(await got?.bytes()).toEqual(data.subarray(5 * MiB - 2, 5 * MiB + 2));
  });

  it("a part URL is bound to its upload, part number and key", async () => {
    const k = key("bound-part.bin");
    const uploadId = await storage.createMultipartUpload(k);
    const url = new URL(
      await storage.presignUploadPart(k, uploadId, 1, { expiresIn: 300, size: 1 }),
    );
    const other = new URL(url);
    other.searchParams.set("partNumber", "2");
    expect((await fetch(other, { method: "PUT", body: "x" })).status).toBe(403);
    const otherKey = new URL(url);
    otherKey.pathname = otherKey.pathname.replace(/bound-part\.bin$/, "elsewhere.bin");
    expect((await fetch(otherKey, { method: "PUT", body: "x" })).status).toBe(403);
    await storage.abortMultipartUpload(k, uploadId);
  });

  it("an aborted browser upload leaves no object, and its part URLs stop working", async () => {
    const k = key("aborted-browser.bin");
    const uploadId = await storage.createMultipartUpload(k);
    const url = await storage.presignUploadPart(k, uploadId, 1, { expiresIn: 300, size: MiB });
    expect((await fetch(url, { method: "PUT", body: pattern(MiB, 5) })).status).toBe(200);
    await storage.abortMultipartUpload(k, uploadId);
    expect((await fetch(url, { method: "PUT", body: pattern(MiB, 6) })).status).toBe(404);
    await expect(
      storage.completeMultipartUpload(k, uploadId, [{ partNumber: 1, etag: "x" }]),
    ).rejects.toThrow();
    expect(await storage.head(k)).toBeNull();
    // Aborting twice is harmless.
    await storage.abortMultipartUpload(k, uploadId);
  });

  it("an abandoned multipart upload can no longer be completed, with its real part (D-155)", async () => {
    const k = key("abandoned.bin");
    const uploadId = await storage.createMultipartUpload(k);
    const url = await storage.presignUploadPart(k, uploadId, 1, { expiresIn: 300, size: MiB });
    const sent = await fetch(url, { method: "PUT", body: pattern(MiB, 7) });
    const etag = sent.headers.get("etag") ?? "";
    expect(etag).not.toBe("");
    // What the pass does: abort, then delete the object, which is not there.
    await storage.abortMultipartUpload(k, uploadId);
    await storage.delete(k);
    await expect(
      storage.completeMultipartUpload(k, uploadId, [{ partNumber: 1, etag }]),
    ).rejects.toThrow();
    expect(await storage.head(k)).toBeNull();
  });

  it("aborting a completed multipart upload is harmless; deleting then removes the object", async () => {
    const k = key("completed-then-aborted.bin");
    const uploadId = await storage.createMultipartUpload(k);
    const url = await storage.presignUploadPart(k, uploadId, 1, { expiresIn: 300, size: MiB });
    const sent = await fetch(url, { method: "PUT", body: pattern(MiB, 8) });
    await storage.completeMultipartUpload(k, uploadId, [
      { partNumber: 1, etag: sent.headers.get("etag") ?? "" },
    ]);
    await storage.abortMultipartUpload(k, uploadId);
    expect(await storage.head(k)).not.toBeNull();
    await storage.delete(k);
    expect(await storage.head(k)).toBeNull();
  });

  it("allows the CORS preflight a browser upload sends", async () => {
    const url = await storage.presignPut(key("cors.bin"), {
      expiresIn: 300,
      contentType: "application/octet-stream",
      size: 10,
    });
    const res = await fetch(url, {
      method: "OPTIONS",
      headers: {
        Origin: origin ?? "http://localhost:5173",
        "Access-Control-Request-Method": "PUT",
        "Access-Control-Request-Headers": "content-type",
      },
    });
    expect([200, 204]).toContain(res.status);
    expect(res.headers.get("access-control-allow-origin")).toMatch(
      new RegExp(`^(\\*|${(origin ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})$`),
    );
    expect(res.headers.get("access-control-allow-methods") ?? "").toMatch(/PUT/i);
  });
});
