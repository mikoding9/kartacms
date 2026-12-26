import type { Context } from "hono";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import { errorJson, notAChoiceMessage } from "../errors.js";
import type { RouteDoc } from "../openapi/types.js";
import type { PermissionService } from "../permissions/service.js";
import type { IssueOptions, TileTokenClaims, TileTokenService } from "../tiles/types.js";

const ExchangeBody = z.strictObject({
  layers: z.array(z.uuid()).max(500).optional(),
  /** "View as <team>" (D-084): an admin's session only, with exactly one layer. */
  asTeam: z.uuid().optional(),
});

type Parsed =
  | { ok: true; layers: string[] | undefined; asTeam: string | undefined }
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
  const { layers, asTeam } = body.data;
  return { ok: true, layers: layers === undefined ? undefined : [...new Set(layers)], asTeam };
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

const asTeamWithKey = {
  error: "invalid_body",
  message: "asTeam is for an admin's session, not an API key.",
} as const;

/**
 * `POST /api/tile-tokens` with a map key (D-044 item 4, D-072), which has no
 * user, so it comes before the session guard and after `keyGate`, which has
 * checked the key. Anything else goes on to the exchange below. A token never
 * outlives its key.
 */
export function mapKeyTileTokens(tokens: TileTokenService, now: () => Date = () => new Date()) {
  return createMiddleware<AuthEnv>(async (c, next) => {
    const key = c.var.mapKey;
    if (!key?.mapId) return next();
    const body = await parseBody(c);
    if (!body.ok) return body.response;
    if (body.asTeam !== undefined) return c.json(asTeamWithKey, 400);
    const claims: TileTokenClaims = {
      sub: `key:${key.id}`,
      teams: [],
      admin: false,
      map: key.mapId,
      ...(body.layers === undefined ? {} : { layers: body.layers }),
    };
    return issueResponse(c, tokens, claims, now(), { notAfter: key.expiresAt });
  });
}

/**
 * The tile-token exchange (D-044) for a session or a personal key, under /api
 * after the guard: it becomes a short-lived tile token, so sessions never
 * reach the tile path. This is where the database lookup happens (the guard).
 */
export function tileTokenRoutes(
  tokens: TileTokenService,
  now: () => Date = () => new Date(),
  teams?: Pick<PermissionService, "team"> | undefined,
): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();

  routes.post("/tile-tokens", async (c) => {
    const body = await parseBody(c);
    if (!body.ok) return body.response;
    const user = c.var.user;
    const key = c.var.key;
    if (body.asTeam !== undefined) {
      if (key) return c.json(asTeamWithKey, 400);
      // "View as <team>" (D-084): the team's read of one layer, rules included.
      if (!user.isAdmin) {
        return c.json(
          { error: "admin_required", message: "Only admins can view a layer as a team." },
          403,
        );
      }
      if (body.layers?.length !== 1) {
        return c.json(
          { error: "invalid_body", message: "asTeam needs exactly one layer in layers." },
          400,
        );
      }
      const team = await teams?.team(body.asTeam);
      if (!team) {
        return c.json(
          errorJson("team_not_found", notAChoiceMessage("team"), { id: body.asTeam }),
          422,
        );
      }
      return issueResponse(
        c,
        tokens,
        { sub: user.id, teams: [team.id], admin: false, layers: body.layers },
        now(),
      );
    }
    const claims: TileTokenClaims = {
      sub: user.id,
      teams: user.teams.map((t) => t.id),
      admin: user.isAdmin,
    };
    if (body.layers !== undefined) claims.layers = body.layers;
    return issueResponse(c, tokens, claims, now(), key ? { notAfter: key.expiresAt } : undefined);
  });

  return routes;
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

/** Both handlers of `POST /api/tile-tokens`: one route, one description. */
export const tileTokenDocs: RouteDoc[] = [
  {
    method: "post",
    path: "/tile-tokens",
    operationId: "createTileToken",
    tag: "Tile tokens",
    summary: "Get a tile token",
    description: [
      "Exchanges a session or an API key for a short-lived tile token, for /ogc and /pub (D-044). Send it as `Authorization: Bearer <token>`, or as `?token=` where headers cannot be set. Tokens are checked by signature and expiry only, so a change of rights reaches them only when they expire: get a new one before `expiresAt`.",
      "",
      "- **API key:** send `Authorization: Bearer karta_…`; no session is needed, and the key decides even if a session cookie comes too (D-072). A map key gives a token for its map and the map's layers; a personal key one with its user's rights. The token never outlives the key.",
      "- **Session:** without a key, the signed-in user's session; the token carries their teams.",
      "- `layers` limits the token to those layers; absent, it reads what the teams or key may.",
      '- `asTeam` (admins\' sessions only): the token reads one layer as someone in only that team would, row rules included ("View as", D-084).',
      "",
      "The body may be empty. The answer is never cached.",
    ].join("\n"),
    bodyOptional: true,
    auth: "user",
    stability: "stable",
    body: ExchangeBody,
    bodyExamples: {
      "Everything the caller may read": {},
      "Two layers only": {
        layers: ["0b6f9a52-6a3e-4d8e-9a43-2f1d8c7e5b10", "7c2e4f81-93d5-4b6a-8e0f-1a2b3c4d5e6f"],
      },
    },
    responses: {
      200: {
        description: "The token.",
        schema: z.strictObject({
          token: z.string().meta({ description: "A JWT." }),
          expiresAt: z.iso.datetime().meta({ description: "When it stops working." }),
          expiresIn: z.number().int().meta({ description: "Seconds until then." }),
        }),
        headers: { "Cache-Control": "`no-store`." },
      },
    },
    errors: [
      {
        status: 400,
        code: "invalid_body",
        when: "`asTeam` with an API key, or without exactly one layer in `layers`.",
      },
      { status: 422, code: "team_not_found", when: "No team with the `asTeam` id." },
      {
        status: 401,
        code: "unauthenticated",
        when: "No API key was sent either.",
      },
      {
        status: 401,
        code: "invalid_api_key",
        when: "Comes with `WWW-Authenticate`.",
      },
      {
        status: 403,
        code: "admin_required",
        when: "`asTeam` from a user who is not an admin.",
      },
      {
        status: 403,
        code: "cross_origin_request_refused",
        when: "Session exchange only; an API key works from any origin.",
      },
    ],
  },
];
