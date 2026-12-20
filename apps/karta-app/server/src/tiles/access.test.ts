import { describe, expect, it } from "vitest";
import type { CachedLayer } from "../catalog/cache.js";
import { canReadLayer, tileCacheControl } from "./access.js";
import type { TileCaller, TileTokenClaims } from "./types.js";

const layer = (id: string, visibility: "public" | "private") =>
  ({ id, slug: `layer-${id}`, visibility }) as Partial<CachedLayer> as CachedLayer;

const PUBLIC = layer("aaaaaaaa-0000-4000-8000-000000000001", "public");
const PRIVATE = layer("aaaaaaaa-0000-4000-8000-000000000002", "private");
const OTHER = "aaaaaaaa-0000-4000-8000-000000000003";

const anonymous: TileCaller = { kind: "anonymous" };
const token = (claims: Partial<TileTokenClaims>): TileCaller => ({
  kind: "token",
  claims: { sub: "u", role: "r", admin: false, ...claims },
  expiresAt: new Date(Date.now() + 60_000),
});

describe("canReadLayer", () => {
  it("lets anyone read a public layer", () => {
    expect(canReadLayer(anonymous, PUBLIC)).toBe(true);
    expect(canReadLayer(token({}), PUBLIC)).toBe(true);
    expect(canReadLayer(token({ admin: true }), PUBLIC)).toBe(true);
  });

  it("does not let a token's layer limit hide a public layer", () => {
    expect(canReadLayer(token({ layers: [OTHER] }), PUBLIC)).toBe(true);
    expect(canReadLayer(token({ admin: true, layers: [] }), PUBLIC)).toBe(true);
  });

  it("refuses a private layer to anonymous callers", () => {
    expect(canReadLayer(anonymous, PRIVATE)).toBe(false);
  });

  it("lets an admin token read a private layer within its limit", () => {
    expect(canReadLayer(token({ admin: true }), PRIVATE)).toBe(true);
    expect(canReadLayer(token({ admin: true, layers: [PRIVATE.id] }), PRIVATE)).toBe(true);
    expect(canReadLayer(token({ admin: true, layers: [OTHER] }), PRIVATE)).toBe(false);
    expect(canReadLayer(token({ admin: true, layers: [] }), PRIVATE)).toBe(false);
  });

  it("refuses a private layer to non-admin tokens for now", () => {
    expect(canReadLayer(token({}), PRIVATE)).toBe(false);
    expect(canReadLayer(token({ layers: [PRIVATE.id] }), PRIVATE)).toBe(false);
  });
});

describe("tileCacheControl", () => {
  it("revalidates always, and keeps private tiles out of shared caches", () => {
    expect(tileCacheControl(PUBLIC)).toBe("public, no-cache");
    expect(tileCacheControl(PRIVATE)).toBe("private, no-cache");
  });
});
