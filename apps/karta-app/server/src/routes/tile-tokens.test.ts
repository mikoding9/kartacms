import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { AuthEnv, CurrentUser } from "../auth/guard.js";
import { createTileTokenService } from "../tiles/token.js";
import { tileTokenRoutes } from "./tile-tokens.js";

const T0 = new Date("2026-12-21T12:00:00Z");
const LAYER = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

const editor: CurrentUser = {
  id: "user-1",
  email: "editor@example.test",
  name: "Editor",
  roleId: "role-editor",
  roleName: "Editor",
  isAdmin: false,
};

function setup(user: CurrentUser = editor) {
  const tokens = createTileTokenService({ secret: "s".repeat(40), ttlSeconds: 300, now: () => T0 });
  const app = new Hono<AuthEnv>();
  app.use(async (c, next) => {
    c.set("user", user);
    await next();
  });
  app.route(
    "/api",
    tileTokenRoutes(tokens, () => T0),
  );
  const post = (body?: string, headers: Record<string, string> = {}) =>
    app.request("/api/tile-tokens", {
      method: "POST",
      ...(body === undefined ? {} : { body }),
      headers: { "content-type": "application/json", ...headers },
    });
  return { tokens, post };
}

describe("POST /tile-tokens", () => {
  it("exchanges the session for a token carrying the user's sub, role and admin flag", async () => {
    const { tokens, post } = setup();
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { token: string; expiresAt: string; expiresIn: number };
    expect(body.expiresAt).toBe("2026-12-21T12:05:00.000Z");
    expect(body.expiresIn).toBe(300);
    expect(await tokens.verify(body.token)).toEqual({
      ok: true,
      caller: {
        kind: "token",
        claims: { sub: "user-1", role: "role-editor", admin: false },
        expiresAt: new Date(body.expiresAt),
      },
    });
  });

  it("carries the admin flag and a layer limit", async () => {
    const { tokens, post } = setup({ ...editor, isAdmin: true });
    const res = await post(JSON.stringify({ layers: [LAYER, LAYER] }));
    expect(res.status).toBe(200);
    const { token } = (await res.json()) as { token: string };
    const result = await tokens.verify(token);
    expect(result.ok && result.caller.kind === "token" && result.caller.claims).toEqual({
      sub: "user-1",
      role: "role-editor",
      admin: true,
      layers: [LAYER],
    });
  });

  it("accepts an empty object", async () => {
    const { post } = setup();
    expect((await post("{}")).status).toBe(200);
  });

  it("rejects bad bodies", async () => {
    const { post } = setup();
    for (const body of [
      "not json",
      "[]",
      "null",
      JSON.stringify({ layers: ["not-a-uuid"] }),
      JSON.stringify({ layers: LAYER }),
      JSON.stringify({ layers: [LAYER], admin: true }),
      JSON.stringify({ layers: Array.from({ length: 501 }, () => LAYER) }),
    ]) {
      const res = await post(body);
      expect(res.status, body.slice(0, 40)).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_body");
    }
  });
});
