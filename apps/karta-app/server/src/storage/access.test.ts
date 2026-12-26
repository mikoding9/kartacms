import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { watchStorage } from "./health.js";
import { createStorage, StorageRefusedError } from "./storage.js";
import type { StorageSettings } from "./types.js";

const ACCESS_KEY = "test-access-key";
const settings: StorageSettings = {
  endpoint: "http://rustfs:9000",
  bucket: "karta",
  prefix: "site-a/",
  region: "us-east-1",
  accessKey: ACCESS_KEY,
  secretKey: "test-secret-key",
};

const refusal = (code: string) =>
  new Response(
    `<?xml version="1.0"?><Error><Code>${code}</Code><AWSAccessKeyId>${ACCESS_KEY}</AWSAccessKeyId></Error>`,
    { status: 403, headers: { "content-type": "application/xml" } },
  );
const list = (...keys: string[]) =>
  new Response(
    `<?xml version="1.0"?><ListBucketResult><KeyCount>${keys.length}</KeyCount>${keys
      .map((k) => `<Contents><Key>${k}</Key><Size>1</Size></Contents>`)
      .join("")}</ListBucketResult>`,
    { status: 200, headers: { "content-type": "application/xml" } },
  );

/** A storage that answers each request as told: by method, key under the prefix, and query. */
function storageThat(answer: (method: string, key: string, url: URL) => Response) {
  return createStorage(settings, "http://storage.localhost", {
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      return answer(init?.method ?? "GET", url.pathname.replace("/karta/site-a/", ""), url);
    }) as typeof fetch,
  });
}
const isList = (url: URL) => url.searchParams.has("list-type");

describe("a key without a right (D-221)", () => {
  it("says what was refused and which setting to look at, and never the key", async () => {
    for (const code of ["AccessDenied", "InvalidAccessKeyId"]) {
      const storage = storageThat(() => refusal(code));
      const calls: [string, () => Promise<unknown>][] = [
        ["write site-a/uploads/a", () => storage.put("uploads/a", "x")],
        ["read site-a/uploads/a", () => storage.get("uploads/a")],
        ["read site-a/uploads/a", () => storage.head("uploads/a")],
        ["delete site-a/uploads/a", () => storage.delete("uploads/a")],
        ["write site-a/uploads/a", () => storage.createMultipartUpload("uploads/a")],
        ["end an upload in parts", () => storage.abortMultipartUpload("uploads/a", "u")],
      ];
      for (const [what, call] of calls) {
        const error = await call().then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(error).toBeInstanceOf(StorageRefusedError);
        const { message, stack, cause } = error as Error;
        expect(message).toContain(what);
        expect(message).toContain("KARTA_STORAGE_ACCESS_KEY");
        expect(`${message}${stack}${JSON.stringify(error)}`).not.toContain(ACCESS_KEY);
        expect(cause).toBeUndefined();
      }
    }
  });

  it("a missing file is missing, also when storage says 403 for it", async () => {
    const storage = storageThat((_m, _k, url) =>
      isList(url) ? list("site-a/uploads/a.zip") : refusal("AccessDenied"),
    );
    // Only a longer name is there.
    expect(await storage.head("uploads/a")).toBeNull();
    expect(await storage.get("uploads/a")).toBeNull();
    await expect(storage.head("uploads/a.zip")).rejects.toThrow(StorageRefusedError);
  });
});

describe("refusals", () => {
  const missing = () => new Response("", { status: 404 });

  it("is empty for a key that may do its work, and stores nothing", async () => {
    const wrote: string[] = [];
    const storage = storageThat((method, key, url) => {
      if (isList(url)) return list(`${url.searchParams.get("prefix")}one`);
      if (method === "PUT" && !url.searchParams.has("uploadId")) wrote.push(key);
      return method === "HEAD"
        ? new Response(null, { status: 200, headers: { etag: '"a"' } })
        : missing();
    });
    expect(await storage.refusals()).toEqual([]);
    expect(wrote).toEqual([]);
  });

  it("names each right that is missing", async () => {
    const storage = storageThat((method, key, url) => {
      if (isList(url)) {
        const area = url.searchParams.get("prefix");
        return area === "site-a/exports/" ? refusal("AccessDenied") : list(`${area}one`);
      }
      if (method === "HEAD") {
        return key.startsWith("builds/")
          ? refusal("AccessDenied")
          : new Response(null, { status: 200, headers: { etag: '"a"' } });
      }
      return key.startsWith("uploads/") ? refusal("AccessDenied") : missing();
    });
    expect(await storage.refusals()).toEqual([
      "write uploads/",
      "delete uploads/",
      "end uploads in parts to uploads/",
      "read builds/",
      "list exports/",
    ]);
  });

  it("throws when the bucket isn't there", async () => {
    await expect(storageThat(missing).refusals()).rejects.toThrow("karta doesn't exist");
  });
});

describe("watchStorage", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("says once what is wrong, asks again, and says when it is right", async () => {
    const answers: (string[] | Error)[] = [
      new Error("no route"),
      ["write uploads/"],
      ["write uploads/"],
      [],
    ];
    const log: string[] = [];
    const watch = watchStorage(
      {
        refusals: async () => {
          const next = answers.shift() ?? [];
          if (next instanceof Error) throw next;
          return next;
        },
      },
      (message) => log.push(message),
    );
    expect(watch.current()).toEqual({ status: "checking", refused: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(watch.current().status).toBe("unreachable");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(watch.current()).toEqual({ status: "refused", refused: ["write uploads/"] });
    await vi.advanceTimersByTimeAsync(20_000 + 40_000);
    expect(watch.current()).toEqual({ status: "ok", refused: [] });
    expect(log).toHaveLength(3);
    expect(log[1]).toContain("write uploads/");
    watch.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});
