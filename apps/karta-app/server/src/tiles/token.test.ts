import { SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import type { CachedApiKey } from "../catalog/cache.js";
import { generateKey } from "../keys/key.js";
import { createTileTokenService, TILE_TOKEN_AUDIENCE, TILE_TOKEN_TYPE } from "./token.js";

const SECRET = "current-secret-current-secret-current-secret";
const PREVIOUS = "previous-secret-previous-secret-previous-secret";
const OTHER = "other-secret-other-secret-other-secret-other";
const LAYER = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const T0 = new Date("2026-12-21T12:00:00Z");

function clock(start = T0) {
  let t = start.getTime();
  return { now: () => new Date(t), advance: (s: number) => (t += s * 1000) };
}

const claims = { sub: "user-1", teams: ["team-1", "team-2"], admin: true };

async function rawToken(
  secret: string,
  payload: Record<string, unknown>,
  options: { aud?: string; typ?: string; alg?: string; exp?: number } = {},
) {
  const iat = Math.floor(T0.getTime() / 1000);
  return new SignJWT(payload)
    .setProtectedHeader({ alg: options.alg ?? "HS256", typ: options.typ ?? TILE_TOKEN_TYPE })
    .setAudience(options.aud ?? TILE_TOKEN_AUDIENCE)
    .setIssuedAt(iat)
    .setExpirationTime(options.exp ?? iat + 300)
    .sign(new TextEncoder().encode(secret));
}

const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

describe("tile token service", () => {
  it("round-trips and preserves claims", async () => {
    const c = clock();
    const service = createTileTokenService({ secret: SECRET, ttlSeconds: 300, now: c.now });
    const issued = await service.issue({ ...claims, layers: [LAYER] });
    expect(issued.expiresAt.toISOString()).toBe("2026-12-21T12:05:00.000Z");
    const result = await service.verify(issued.token);
    expect(result).toEqual({
      ok: true,
      caller: {
        kind: "token",
        claims: { ...claims, layers: [LAYER] },
        expiresAt: issued.expiresAt,
      },
    });
  });

  it("leaves layers out when the token has no limit", async () => {
    const service = createTileTokenService({ secret: SECRET, ttlSeconds: 300 });
    const result = await service.verify((await service.issue(claims)).token);
    expect(result.ok && result.caller.kind === "token" && result.caller.claims).toEqual(claims);
  });

  it("refuses an expired token", async () => {
    const c = clock();
    const service = createTileTokenService({ secret: SECRET, ttlSeconds: 300, now: c.now });
    const { token } = await service.issue(claims);
    c.advance(299);
    expect((await service.verify(token)).ok).toBe(true);
    c.advance(2);
    expect(await service.verify(token)).toEqual({ ok: false, error: "expired_token" });
  });

  it("accepts a token signed with the previous secret only while configured", async () => {
    const old = createTileTokenService({ secret: PREVIOUS, ttlSeconds: 300 });
    const { token } = await old.issue(claims);
    const rotated = createTileTokenService({
      secret: SECRET,
      previousSecret: PREVIOUS,
      ttlSeconds: 300,
    });
    expect((await rotated.verify(token)).ok).toBe(true);
    const done = createTileTokenService({ secret: SECRET, ttlSeconds: 300 });
    expect(await done.verify(token)).toEqual({ ok: false, error: "invalid_token" });
  });

  it("reports expiry of a previous-secret token as expired", async () => {
    const c = clock();
    const old = createTileTokenService({ secret: PREVIOUS, ttlSeconds: 300, now: c.now });
    const { token } = await old.issue(claims);
    c.advance(400);
    const rotated = createTileTokenService({
      secret: SECRET,
      previousSecret: PREVIOUS,
      ttlSeconds: 300,
      now: c.now,
    });
    expect(await rotated.verify(token)).toEqual({ ok: false, error: "expired_token" });
  });

  it("issues with the current secret, not the previous one", async () => {
    const rotated = createTileTokenService({
      secret: SECRET,
      previousSecret: PREVIOUS,
      ttlSeconds: 300,
    });
    const { token } = await rotated.issue(claims);
    const current = createTileTokenService({ secret: SECRET, ttlSeconds: 300 });
    expect((await current.verify(token)).ok).toBe(true);
  });

  it("refuses a token signed with another secret, even an expired one", async () => {
    const c = clock();
    const service = createTileTokenService({ secret: SECRET, ttlSeconds: 300, now: c.now });
    const other = createTileTokenService({ secret: OTHER, ttlSeconds: 300, now: c.now });
    const { token } = await other.issue(claims);
    expect(await service.verify(token)).toEqual({ ok: false, error: "invalid_token" });
    c.advance(1000);
    expect(await service.verify(token)).toEqual({ ok: false, error: "invalid_token" });
  });

  it("refuses the wrong audience, type header or algorithm", async () => {
    const service = createTileTokenService({ secret: SECRET, ttlSeconds: 300, now: () => T0 });
    const payload = { sub: "u", teams: ["t"], admin: true };
    for (const token of [
      await rawToken(SECRET, payload, { aud: "something-else" }),
      await rawToken(SECRET, payload, { typ: "JWT" }),
      await rawToken(SECRET, payload, { alg: "HS512" }),
    ]) {
      expect(await service.verify(token)).toEqual({ ok: false, error: "invalid_token" });
    }
  });

  it("refuses claims of the wrong shape", async () => {
    const service = createTileTokenService({ secret: SECRET, ttlSeconds: 300, now: () => T0 });
    for (const payload of [
      { sub: "u", teams: ["t"], admin: "yes" },
      { sub: "u", admin: true },
      // A token from before teams, and lists that are not team ids.
      { sub: "u", role: "r", admin: true },
      { sub: "u", teams: "t", admin: true },
      { sub: "u", teams: [""], admin: true },
      { sub: "u", teams: [1], admin: true },
      { sub: "u", teams: null, admin: true },
      { teams: ["t"], admin: true },
      { sub: "u", teams: ["t"], admin: true, layers: "all" },
      { sub: "u", teams: ["t"], admin: true, layers: [1] },
    ]) {
      const token = await rawToken(SECRET, payload);
      expect(await service.verify(token)).toEqual({ ok: false, error: "invalid_token" });
    }
  });

  it("refuses alg none, a tampered payload and garbage without throwing", async () => {
    const service = createTileTokenService({ secret: SECRET, ttlSeconds: 300, now: () => T0 });
    const { token } = await service.issue({ ...claims, admin: false });
    const [header, , signature] = token.split(".");
    const exp = Math.floor(T0.getTime() / 1000) + 300;
    const forged = b64url({
      sub: "user-1",
      teams: ["team-1", "team-2"],
      admin: true,
      aud: TILE_TOKEN_AUDIENCE,
      exp,
    });
    const none = `${b64url({ alg: "none", typ: TILE_TOKEN_TYPE })}.${forged}.`;
    for (const bad of [
      `${header}.${forged}.${signature}`,
      none,
      "",
      "not-a-jwt",
      "a.b.c",
      `${token}x`,
    ]) {
      expect(await service.verify(bad)).toEqual({ ok: false, error: "invalid_token" });
    }
  });

  describe("authenticate", () => {
    const service = createTileTokenService({ secret: SECRET, ttlSeconds: 300 });
    const url = "http://karta.test/ogc/collections/x/tiles/WebMercatorQuad/0/0/0";

    it("treats a request without a credential as anonymous", async () => {
      expect(await service.authenticate(new Request(url))).toEqual({
        ok: true,
        caller: { kind: "anonymous" },
      });
    });

    it("reads a Bearer header, any case", async () => {
      const { token } = await service.issue(claims);
      for (const scheme of ["Bearer", "bearer", "BEARER"]) {
        const request = new Request(url, { headers: { Authorization: `${scheme} ${token}` } });
        expect((await service.authenticate(request)).ok).toBe(true);
      }
    });

    it("reads the token query parameter", async () => {
      const { token } = await service.issue(claims);
      const result = await service.authenticate(new Request(`${url}?token=${token}`));
      expect(result.ok && result.caller.kind).toBe("token");
    });

    it("accepts the same token in both places and refuses different ones", async () => {
      const { token } = await service.issue(claims);
      const { token: other } = await service.issue({ ...claims, sub: "user-2" });
      const same = new Request(`${url}?token=${token}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect((await service.authenticate(same)).ok).toBe(true);
      const differ = new Request(`${url}?token=${other}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(await service.authenticate(differ)).toEqual({ ok: false, error: "invalid_token" });
      const twice = new Request(`${url}?token=${token}&token=${other}`);
      expect(await service.authenticate(twice)).toEqual({ ok: false, error: "invalid_token" });
    });

    it("refuses an empty token, an empty Bearer and other schemes", async () => {
      const { token } = await service.issue(claims);
      for (const request of [
        new Request(`${url}?token=`),
        new Request(url, { headers: { Authorization: "Bearer " } }),
        new Request(url, { headers: { Authorization: `Basic ${token}` } }),
        new Request(url, { headers: { Authorization: token } }),
      ]) {
        expect(await service.authenticate(request)).toEqual({ ok: false, error: "invalid_token" });
      }
    });

    it("refuses an invalid token instead of falling back to anonymous", async () => {
      const request = new Request(`${url}?token=garbage`);
      expect(await service.authenticate(request)).toEqual({ ok: false, error: "invalid_token" });
    });
  });

  describe("map tokens and the expiry cap", () => {
    it("round-trips a map claim, with no teams", async () => {
      const service = createTileTokenService({ secret: SECRET, ttlSeconds: 300, now: clock().now });
      const mapClaims = { sub: "key:k1", teams: [], admin: false, map: "map-1" };
      const issued = await service.issue(mapClaims);
      const result = await service.verify(issued.token);
      expect(result.ok && result.caller.kind === "token" && result.caller.claims).toEqual(
        mapClaims,
      );
    });

    it("never issues or accepts an admin map token", async () => {
      const service = createTileTokenService({ secret: SECRET, ttlSeconds: 300, now: clock().now });
      await expect(service.issue({ ...claims, map: "map-1" })).rejects.toThrow();
      const forged = await rawToken(SECRET, { sub: "s", teams: [], admin: true, map: "map-1" });
      expect(await service.verify(forged)).toEqual({ ok: false, error: "invalid_token" });
    });

    it("never issues or accepts a map token with teams", async () => {
      const service = createTileTokenService({ secret: SECRET, ttlSeconds: 300, now: clock().now });
      const both = { sub: "s", teams: ["t"], admin: false, map: "map-1" };
      await expect(service.issue(both)).rejects.toThrow();
      const forged = await rawToken(SECRET, both);
      expect(await service.verify(forged)).toEqual({ ok: false, error: "invalid_token" });
    });

    it("caps the expiry at notAfter, and leaves it alone when notAfter is later", async () => {
      const service = createTileTokenService({ secret: SECRET, ttlSeconds: 300, now: clock().now });
      const soon = new Date(T0.getTime() + 90_500);
      const capped = await service.issue(claims, { notAfter: soon });
      expect(capped.expiresAt.toISOString()).toBe("2026-12-21T12:01:30.000Z");
      const late = await service.issue(claims, { notAfter: new Date(T0.getTime() + 3_600_000) });
      expect(late.expiresAt.toISOString()).toBe("2026-12-21T12:05:00.000Z");
      const never = await service.issue(claims, { notAfter: null });
      expect(never.expiresAt.toISOString()).toBe("2026-12-21T12:05:00.000Z");
    });
  });

  describe("authenticate with API keys (D-072)", () => {
    const url = "http://karta.test/ogc/collections/x/tiles/WebMercatorQuad/0/0/0";
    const good = generateKey();
    const expired = generateKey();
    const later = generateKey();
    const unknown = generateKey();
    const cached = (over: Partial<CachedApiKey>): CachedApiKey => ({
      id: "k1",
      kind: "map",
      mapId: "map-1",
      userId: "u1",
      userRole: "admin",
      userTeamIds: [],
      userIsAdmin: true,
      userActive: true,
      expiresAt: null,
      revokedAt: null,
      ...over,
    });
    const c = clock();
    const byHash = new Map([
      [good.hash, cached({})],
      [expired.hash, cached({ id: "k2", expiresAt: T0 })],
      [later.hash, cached({ id: "k3", expiresAt: new Date(T0.getTime() + 1000) })],
    ]);
    const lookups: string[] = [];
    const service = createTileTokenService({
      secret: SECRET,
      ttlSeconds: 300,
      now: c.now,
      apiKeys: async (hash) => {
        lookups.push(hash);
        return byHash.get(hash);
      },
    });
    const bearer = (value: string) => ({ headers: { Authorization: `Bearer ${value}` } });

    it("reads a key from the Bearer header or ?api_key=, resolved by its hash", async () => {
      for (const request of [
        new Request(url, bearer(good.key)),
        new Request(`${url}?api_key=${good.key}`),
        new Request(`${url}?api_key=${good.key}`, bearer(good.key)),
      ]) {
        expect(await service.authenticate(request)).toEqual({
          ok: true,
          caller: { kind: "key", key: cached({}) },
        });
      }
      expect(lookups.at(-1)).toBe(good.hash);
    });

    it("refuses malformed, unknown and expired keys as invalid_api_key", async () => {
      for (const request of [
        new Request(url, bearer("karta_nope")),
        new Request(url, bearer(`${good.key}x`)),
        new Request(`${url}?api_key=nope`),
        new Request(`${url}?api_key=`),
        new Request(url, bearer(unknown.key)),
        new Request(url, bearer(expired.key)),
        new Request(`${url}?api_key=${good.key}&api_key=${unknown.key}`),
        new Request(`${url}?api_key=${unknown.key}`, bearer(good.key)),
      ]) {
        expect(await service.authenticate(request), request.url).toEqual({
          ok: false,
          error: "invalid_api_key",
        });
      }
    });

    it("refuses a key once it expires", async () => {
      const t = clock();
      const s = createTileTokenService({
        secret: SECRET,
        ttlSeconds: 300,
        now: t.now,
        apiKeys: async (hash) => byHash.get(hash),
      });
      expect((await s.authenticate(new Request(url, bearer(later.key)))).ok).toBe(true);
      t.advance(1);
      expect(await s.authenticate(new Request(url, bearer(later.key)))).toEqual({
        ok: false,
        error: "invalid_api_key",
      });
    });

    it("refuses a revoked key even if a stale lookup returns it", async () => {
      const s = createTileTokenService({
        secret: SECRET,
        ttlSeconds: 300,
        apiKeys: async () => cached({ revokedAt: new Date(0) }),
      });
      expect(await s.authenticate(new Request(url, bearer(good.key)))).toEqual({
        ok: false,
        error: "invalid_api_key",
      });
    });

    it("refuses every key when no lookup is configured", async () => {
      const s = createTileTokenService({ secret: SECRET, ttlSeconds: 300 });
      expect(await s.authenticate(new Request(url, bearer(good.key)))).toEqual({
        ok: false,
        error: "invalid_api_key",
      });
    });

    it("refuses a key and a token together", async () => {
      const { token } = await service.issue(claims);
      for (const request of [
        new Request(`${url}?token=${token}`, bearer(good.key)),
        new Request(`${url}?api_key=${good.key}`, bearer(token)),
      ]) {
        expect((await service.authenticate(request)).ok).toBe(false);
      }
    });

    it("still reads tile tokens: only bearer values starting with karta_ are keys", async () => {
      const { token } = await service.issue(claims);
      const result = await service.authenticate(new Request(url, bearer(token)));
      expect(result.ok && result.caller.kind).toBe("token");
    });
  });
});
