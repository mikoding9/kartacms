import { SignJWT } from "jose";
import { describe, expect, it } from "vitest";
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

const claims = { sub: "user-1", role: "role-1", admin: true };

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
    const payload = { sub: "u", role: "r", admin: true };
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
      { sub: "u", role: "r", admin: "yes" },
      { sub: "u", admin: true },
      { role: "r", admin: true },
      { sub: "u", role: "r", admin: true, layers: "all" },
      { sub: "u", role: "r", admin: true, layers: [1] },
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
      role: "role-1",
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
});
