import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.js";

const status = async (app: ReturnType<typeof createApp>, path: string) =>
  (await app.request(path)).status;

describe("createApp: role flag (D-053)", () => {
  it("serves everything with role all", async () => {
    const app = createApp({ serverRole: "all" });
    expect(await status(app, "/api/health")).toBe(200);
    expect(await status(app, "/pub/health")).toBe(200);
  });

  it("serves only /api and the SPA with role api", async () => {
    const app = createApp({ serverRole: "api" });
    expect(await status(app, "/api/health")).toBe(200);
    const res = await app.request("/pub/health");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_served_by_this_replica" });
  });

  it("serves only /ogc and /pub with role tiles, and no SPA", async () => {
    const app = createApp({ serverRole: "tiles" });
    expect(await status(app, "/pub/health")).toBe(200);
    expect(await status(app, "/api/health")).toBe(404);
    expect(await status(app, "/maps")).toBe(404);
  });
});

describe("createApp: SPA fallback, mounted last", () => {
  const dist = mkdtempSync(join(tmpdir(), "karta-web-"));
  writeFileSync(join(dist, "index.html"), "<!doctype html><title>kartaCMS</title>");
  writeFileSync(join(dist, "app.js"), "console.log(1)");
  const app = createApp({ serverRole: "all", webDist: dist });

  it("serves files and falls back to index.html for client routes", async () => {
    expect(await (await app.request("/app.js")).text()).toBe("console.log(1)");
    expect(await (await app.request("/layers/abc")).text()).toContain("<title>kartaCMS</title>");
  });

  it("never answers an unknown API path with the SPA", async () => {
    for (const path of ["/api/nope", "/ogc/nope", "/pub/nope", "/api"]) {
      const res = await app.request(path);
      expect(res.status, path).toBe(404);
      expect(res.headers.get("content-type"), path).toContain("application/json");
    }
  });

  it("answers 404 when the SPA is not built", async () => {
    expect(await status(createApp({ serverRole: "all" }), "/layers")).toBe(404);
  });
});
