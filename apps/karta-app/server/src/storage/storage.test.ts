import { describe, expect, it } from "vitest";
import { createStorage, validateKey } from "./storage.js";
import type { StorageSettings } from "./types.js";

const SECRET = "test-secret-key-that-must-not-leak";
const settings: StorageSettings = {
  endpoint: "http://rustfs:9000",
  bucket: "karta",
  prefix: "site-a/",
  region: "us-east-1",
  accessKey: "test-access-key",
  secretKey: SECRET,
};
const PUBLIC = "http://storage.localhost";

/** A fetch that records requests and answers like a minimal S3. */
function recordingFetch() {
  const calls: { url: string; method: string; headers: Record<string, string> }[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    calls.push({ url: String(input), method: init?.method ?? "GET", headers });
    if (init?.method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: { etag: '"abc"', "content-length": "42" },
      });
    }
    if (headers.range) {
      return new Response("0123456789", {
        status: 206,
        headers: { etag: '"abc"', "content-range": "bytes 10-19/42" },
      });
    }
    return new Response("hello", { status: 200, headers: { etag: '"abc"' } });
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}

describe("validateKey", () => {
  it.each(["a", "layers/1/build.pmtiles", "a/b.c/d..e", "sprites/x@2x.png"])(
    "accepts %j",
    (key) => {
      expect(validateKey(key)).toBe(key);
    },
  );

  it.each(["", "/abs", "../up", "a/../b", "a/./b", ".", "a//b", "trailing/", "a\nb", "a\u0000b"])(
    "rejects %j",
    (key) => {
      expect(() => validateKey(key)).toThrow(TypeError);
    },
  );
});

describe("createStorage", () => {
  it("rejects a malformed prefix", () => {
    expect(() => createStorage({ ...settings, prefix: "no-slash" }, PUBLIC)).toThrow();
    expect(() => createStorage({ ...settings, prefix: "/abs/" }, PUBLIC)).toThrow();
    expect(() => createStorage({ ...settings, prefix: "a/../" }, PUBLIC)).toThrow();
    expect(() => createStorage({ ...settings, prefix: "" }, PUBLIC)).not.toThrow();
  });

  it("sends requests to the internal endpoint, path-style, under the prefix", async () => {
    const { calls, fetch } = recordingFetch();
    const storage = createStorage(settings, PUBLIC, { fetch });
    await storage.put("layers/1/a b.json", "{}", { contentType: "application/json" });
    const got = await storage.get("layers/1/a b.json", { range: { start: 10, end: 19 } });
    await storage.delete("x");
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "PUT http://rustfs:9000/karta/site-a/layers/1/a%20b.json",
      "GET http://rustfs:9000/karta/site-a/layers/1/a%20b.json",
      "DELETE http://rustfs:9000/karta/site-a/x",
    ]);
    expect(calls[0]?.headers["content-type"]).toBe("application/json");
    expect(calls[1]?.headers.range).toBe("bytes=10-19");
    expect(got?.status).toBe(206);
    expect(got?.etag).toBe("abc");
    expect(got?.contentRange).toBe("bytes 10-19/42");
    expect(new TextDecoder().decode(await got?.bytes())).toBe("0123456789");
    for (const c of calls) expect(JSON.stringify(c)).not.toContain(SECRET);
  });

  it("refuses bad keys before any request", async () => {
    const { calls, fetch } = recordingFetch();
    const storage = createStorage(settings, PUBLIC, { fetch });
    await expect(storage.get("../other-prefix/x")).rejects.toThrow(TypeError);
    await expect(storage.put("/root", "x")).rejects.toThrow(TypeError);
    await expect(storage.presignGet("a/../../b", { expiresIn: 60 })).rejects.toThrow(TypeError);
    expect(calls).toEqual([]);
  });

  it("rejects an invalid range and a part size below 5 MiB", async () => {
    const { fetch } = recordingFetch();
    const storage = createStorage(settings, PUBLIC, { fetch });
    await expect(storage.get("a", { range: { start: 5, end: 4 } })).rejects.toThrow(RangeError);
    await expect(storage.get("a", { range: { start: -1, end: 4 } })).rejects.toThrow(RangeError);
    await expect(
      storage.multipartUpload("a", new Uint8Array(10), { partSize: 1024 }),
    ).rejects.toThrow(RangeError);
  });

  it("head reads the ETag and size", async () => {
    const { fetch } = recordingFetch();
    const storage = createStorage(settings, PUBLIC, { fetch });
    expect(await storage.head("a")).toEqual({ etag: "abc", size: 42 });
  });
});

describe("pre-signed URLs", () => {
  it("are signed locally, without a request", async () => {
    const { calls, fetch } = recordingFetch();
    const storage = createStorage(settings, PUBLIC, { fetch });
    await storage.presignGet("a", { expiresIn: 60 });
    await storage.presignPut("a", { expiresIn: 60, contentType: "text/plain", size: 1 });
    expect(calls).toEqual([]);
  });

  it("GET: on the public host, path-style, under the prefix, without the secret", async () => {
    const storage = createStorage(settings, PUBLIC);
    const url = new URL(await storage.presignGet("layers/1/build.pmtiles", { expiresIn: 300 }));
    expect(url.origin).toBe("http://storage.localhost");
    expect(url.pathname).toBe("/karta/site-a/layers/1/build.pmtiles");
    const q = url.searchParams;
    expect(q.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
    expect(q.get("X-Amz-Expires")).toBe("300");
    expect(q.get("X-Amz-SignedHeaders")).toBe("host");
    expect(q.get("X-Amz-Credential")).toMatch(
      /^test-access-key\/\d{8}\/us-east-1\/s3\/aws4_request$/,
    );
    expect(q.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
    expect(url.toString()).not.toContain(SECRET);
  });

  it("PUT: signs the size and the content type with the host", async () => {
    const storage = createStorage(settings, "http://localhost:9000/");
    const url = new URL(
      await storage.presignPut("uploads/u1/data.gpkg", {
        expiresIn: 900,
        contentType: "application/geopackage+sqlite3",
        size: 1234,
      }),
    );
    expect(url.host).toBe("localhost:9000");
    expect(url.pathname).toBe("/karta/site-a/uploads/u1/data.gpkg");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("900");
    expect(url.searchParams.get("X-Amz-SignedHeaders")?.split(";")).toEqual([
      "content-length",
      "content-type",
      "host",
    ]);
    expect(url.toString()).not.toContain(SECRET);
  });

  it("differ only by host between two public URLs, and the signature changes", async () => {
    const a = new URL(
      await createStorage(settings, "http://a.example").presignGet("k", { expiresIn: 60 }),
    );
    const b = new URL(
      await createStorage(settings, "http://b.example").presignGet("k", { expiresIn: 60 }),
    );
    expect(a.pathname).toBe(b.pathname);
    expect(a.searchParams.get("X-Amz-Signature")).not.toBe(b.searchParams.get("X-Amz-Signature"));
  });

  it("part URLs carry the upload id and part number, on the public host", async () => {
    const { calls, fetch } = recordingFetch();
    const storage = createStorage(settings, PUBLIC, { fetch });
    const url = new URL(
      await storage.presignUploadPart("uploads/u1/big.gpkg", "upload-123", 7, {
        expiresIn: 600,
        size: 5,
      }),
    );
    expect(calls).toHaveLength(0);
    expect(url.origin).toBe("http://storage.localhost");
    expect(url.pathname).toBe("/karta/site-a/uploads/u1/big.gpkg");
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;host");
    expect(url.searchParams.get("partNumber")).toBe("7");
    expect(url.searchParams.get("uploadId")).toBe("upload-123");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("600");
    expect(url.toString()).not.toContain(SECRET);
  });

  it("refuse a bad part number or an empty upload id", async () => {
    const storage = createStorage(settings, PUBLIC);
    for (const n of [0, 10_001, 1.5]) {
      await expect(
        storage.presignUploadPart("a", "u", n, { expiresIn: 60, size: 1 }),
      ).rejects.toThrow(RangeError);
    }
    await expect(
      storage.presignUploadPart("a", "", 1, { expiresIn: 60, size: 1 }),
    ).rejects.toThrow();
    await expect(storage.presignPut("a", { expiresIn: 60, size: -1 })).rejects.toThrow(RangeError);
    await expect(storage.completeMultipartUpload("a", "u", [])).rejects.toThrow(RangeError);
  });

  it("refuse an out-of-range lifetime", async () => {
    const storage = createStorage(settings, PUBLIC);
    await expect(storage.presignGet("a", { expiresIn: 0 })).rejects.toThrow();
    await expect(storage.presignGet("a", { expiresIn: 604_801 })).rejects.toThrow();
  });
});
