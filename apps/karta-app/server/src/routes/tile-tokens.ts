import type { Context } from "hono";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import { KEY_MARKER } from "../keys/key.js";
import type { ApiKeyService } from "../keys/service.js";
import type { RouteDoc } from "../openapi/types.js";
import type { PermissionService } from "../permissions/service.js";
import type { IssueOptions, TileTokenClaims, TileTokenService } from "../tiles/types.js";

const ExchangeBody = z.strictObject({
  layers: z.array(z.uuid()).max(500).optional(),
  /** "View as <role>" (D-084): an admin's session only, with exactly one layer. */
  asRole: z.uuid().optional(),
});

type Parsed =
  | { ok: true; layers: string[] | undefined; asRole: string | undefined }
  | { ok: false; response: Response };

/** The optional `{ layers }` body, or a 400 response. */
async function parseBody(c: Context): Promise<Parsed> {
  const text = await c.req.text();
  let json: unknown = {};
  if (text.trim() !== "") {
    try {
      json = JSON.parse(text);
    } catch {
      return {
        ok: false,
        response: c.json({ error: "invalid_body", message: "body is not valid JSON" }, 400),
      };
    }
  }
  const body = ExchangeBody.safeParse(json);
  if (!body.success) {
    return {
      ok: false,
      response: c.json({ error: "invalid_body", message: z.prettifyError(body.error) }, 400),
    };
  }
  const { layers, asRole } = body.data;
  return { ok: true, layers: layers === undefined ? undefined : [...new Set(layers)], asRole };
}

/** Issues the token and answers `{ token, expiresAt, expiresIn }`, never cached. */
async function issueResponse(
  c: Context,
  tokens: TileTokenService,
  claims: TileTokenClaims,
  now: Date,
  options?: IssueOptions,
): Promise<Response> {
  const issued = await tokens.issue(claims, options);
  const expiresIn = Math.max(0, Math.round((issued.expiresAt.getTime() - now.getTime()) / 1000));
  c.header("Cache-Control", "no-store");
  return c.json({ token: issued.token, expiresAt: issued.expiresAt.toISOString(), expiresIn });
}

/** The API key in `Authorization: Bearer karta_…`, if that is what the header holds. */
export function bearerKey(request: Request): string | undefined {
  const authorization = request.headers.get("authorization");
  const match = authorization ? /^bearer +(\S+) *$/i.exec(authorization.trim()) : null;
  const value = match?.[1];
  return value?.startsWith(KEY_MARKER) ? value : undefined;
}

/**
 * The key side of `POST /api/tile-tokens` (D-044 item 4, D-072), registered
 * before the session guard: with `Authorization: Bearer karta_…` the key
 * decides, even if a session cookie came too; without one the request goes
 * on to the session exchange. A map key gets a map token; a personal key the
 * claims of its user. A token never outlives its key.
 */
export function keyTileTokens(
  tokens: TileTokenService,
  keys: Pick<ApiKeyService, "resolve">,
  now: () => Date = () => new Date(),
) {
  return createMiddleware(async (c, next) => {
    const presented = bearerKey(c.req.raw);
    if (presented === undefined) return next();
    const refuse = () => {
      c.header("WWW-Authenticate", `Bearer error="invalid_token"`);
      return c.json({ error: "invalid_key", message: "The API key is not valid." }, 401);
    };
    const key = await keys.resolve(presented);
    if (!key) return refuse();
    const body = await parseBody(c);
    if (!body.ok) return body.response;
    if (body.asRole !== undefined) {
      return c.json(
        { error: "invalid_body", message: "asRole is for an admin's session, not an API key." },
        400,
      );
    }
    const limit = body.layers === undefined ? {} : { layers: body.layers };
    let claims: TileTokenClaims;
    if (key.kind === "map" && key.mapId) {
      claims = { sub: `key:${key.id}`, role: "", admin: false, map: key.mapId, ...limit };
    } else if (key.kind === "personal" && key.user?.active) {
      claims = { sub: key.user.id, role: key.user.roleId, admin: key.user.isAdmin, ...limit };
    } else {
      // A personal key whose user is gone or disabled reads nothing.
      return refuse();
    }
    return issueResponse(c, tokens, claims, now(), { notAfter: key.expiresAt });
  });
}

/**
 * The session side of the tile-token exchange (D-044), under /api after the
 * session guard: a session becomes a short-lived tile token, so sessions never
 * reach the tile path. This is where the database lookup happens (the session guard).
 */
export function tileTokenRoutes(
  tokens: TileTokenService,
  now: () => Date = () => new Date(),
  roles?: Pick<PermissionService, "role"> | undefined,
): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();

  routes.post("/tile-tokens", async (c) => {
    const body = await parseBody(c);
    if (!body.ok) return body.response;
    const user = c.var.user;
    if (body.asRole !== undefined) {
      // "View as <role>" (D-084): the role's read of one layer, rules included.
      if (!user.isAdmin) {
        return c.json(
          { error: "admin_required", message: "Only admins can view a layer as a role." },
          403,
        );
      }
      if (body.layers?.length !== 1) {
        return c.json(
          { error: "invalid_body", message: "asRole needs exactly one layer in layers." },
          400,
        );
      }
      const role = await roles?.role(body.asRole);
      if (!role || role.isAdmin) {
        return c.json(
          { error: "invalid_role", message: "asRole must name a role that is not an admin role." },
          400,
        );
      }
      return issueResponse(
        c,
        tokens,
        { sub: user.id, role: role.id, admin: false, layers: body.layers },
        now(),
      );
    }
    const claims: TileTokenClaims = { sub: user.id, role: user.roleId, admin: user.isAdmin };
    if (body.layers !== undefined) claims.layers = body.layers;
    return issueResponse(c, tokens, claims, now());
  });

  return routes;
}

/** OpenAPI descriptions of this file's routes (D-109); see src/openapi/types.ts. */
export const tileTokenDocs: RouteDoc[] = [];
