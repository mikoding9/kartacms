import { Hono } from "hono";
import { z } from "zod";
import { type AuthEnv, adminOnly } from "../auth/guard.js";
import { ApiError, apiErrorResponse } from "../errors.js";
import type { ApiKeyService } from "../keys/service.js";
import { named, Timestamp, Uuid } from "../openapi/schemas.js";
import type { RouteDoc } from "../openapi/types.js";

/** The longest expiry a key can be given at creation. */
const MAX_EXPIRY_YEARS = 5;

const CreateBody = z.strictObject({
  name: z.string().trim().min(1).max(100),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
});

const CreatePersonalBody = CreateBody.extend({
  access: z.enum(["read", "write"]).optional().meta({
    description:
      "What the key may do on /api (D-172), fixed for its life. `read`, the default: read what its user reads. `write`: also change it; such a key must expire within a year.",
  }),
});

const ListQuery = z.strictObject({
  kind: z.enum(["map", "personal"]).optional(),
  mapId: z.string().min(1).max(100).optional(),
  status: z.enum(["active", "expired", "revoked"]).optional(),
});

// --- OpenAPI (D-109) -----------------------------------------------------------------

/** An API key as the API returns it (`ApiKeyJson`); the secret is never in it. */
export const ApiKeySchema = named(
  "ApiKey",
  "An API key. The secret is shown once, when the key is made, and never again.",
  z.strictObject({
    id: Uuid,
    name: z.string(),
    kind: z.enum(["map", "personal"]).meta({
      description:
        "map: reads one map and its layers; personal: acts as its user, within `access`.",
    }),
    map: z.strictObject({ id: Uuid, slug: z.string(), title: z.string() }).nullable(),
    user: z.strictObject({ id: Uuid, name: z.string(), email: z.string() }).nullable(),
    userName: z.string().nullable().meta({ description: "Null once the user is deleted." }),
    prefix: z.string().meta({ description: "The start of the key, to recognise it." }),
    access: z.enum(["read", "write"]).meta({
      description:
        "What a personal key may do on /api: read what its user reads, or also change it (D-172). Map keys only read.",
    }),
    status: z.enum(["active", "expired", "revoked"]),
    createdAt: Timestamp,
    expiresAt: Timestamp.nullable(),
    revokedAt: Timestamp.nullable(),
    lastUsedAt: Timestamp.nullable().meta({
      description: "When it was last used, up to 10 minutes behind; null if it never was.",
    }),
  }),
);

const NewKeySchema = z.strictObject({
  key: ApiKeySchema,
  secret: z.string().meta({
    description: "The whole key, `karta_…`. Shown only in this answer: store it now.",
  }),
});

const createErrors = [
  {
    status: 400,
    code: "invalid_body",
    when: "`expiresAt` is in the past or more than five years ahead.",
  },
] as const;

export const apiKeyDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/api-keys",
    operationId: "listApiKeys",
    tag: "API keys",
    summary: "List API keys",
    description:
      "An admin sees every key and can filter them. Any other user sees only their own personal keys.",
    auth: "user",
    stability: "stable",
    query: ListQuery,
    responses: {
      200: {
        description: "The keys, newest first.",
        schema: z.object({ keys: z.array(ApiKeySchema) }),
      },
    },
  },
  {
    method: "post",
    path: "/api-keys",
    operationId: "createPersonalApiKey",
    tag: "API keys",
    summary: "Make a personal API key",
    description:
      "A personal key acts as its user, with that user's role and teams as they are at each request. Send it as `Authorization: Bearer karta_…` on /api, /ogc and /pub. On /api, `access` decides what it does, and each operation here says which key it takes (D-172).",
    auth: "user",
    stability: "stable",
    body: CreatePersonalBody,
    bodyExamples: {
      "Reads, for a year": { name: "QGIS on my laptop", expiresAt: "2027-12-31T00:00:00Z" },
      "Reads and writes": {
        name: "Nightly load",
        access: "write",
        expiresAt: "2027-03-31T00:00:00Z",
      },
    },
    responses: {
      201: { description: "The key, and its secret (shown once).", schema: NewKeySchema },
    },
    errors: [
      ...createErrors,
      { status: 422, code: "expiry_required", when: "`access` is `write`, without `expiresAt`." },
      {
        status: 422,
        code: "expiry_too_late",
        when: "`access` is `write`, and `expiresAt` is more than a year (366 days) ahead.",
      },
    ],
  },
  {
    method: "post",
    path: "/api-keys/:id/revoke",
    operationId: "revokeApiKey",
    tag: "API keys",
    summary: "Revoke an API key",
    description:
      "The key stops working at once. Tile tokens and signed storage URLs already given for it stay valid until they expire: minutes, or up to an hour for the URLs a file is uploaded to.",
    auth: "user",
    stability: "stable",
    params: { id: "The key's id." },
    responses: {
      200: { description: "The revoked key.", schema: z.object({ key: ApiKeySchema }) },
    },
    errors: [
      { status: 404, code: "api_key_not_found", when: "No such key, or another user's key." },
    ],
  },
  {
    method: "post",
    path: "/maps/:id/keys",
    operationId: "createMapApiKey",
    tag: "API keys",
    summary: "Make a map API key",
    description:
      "A map key reads one map and its layers, for embedding the map in a site. It is not tied to a user.",
    auth: "admin",
    stability: "stable",
    params: { id: "The map's id." },
    body: CreateBody,
    responses: {
      201: { description: "The key, and its secret (shown once).", schema: NewKeySchema },
    },
    errors: [...createErrors, { status: 404, code: "map_not_found", when: "No such map." }],
  },
];

/** The expiry as a Date: in the future, at most five years ahead. */
export function parseExpiry(
  value: string | null | undefined,
  now: Date,
  maxYears = MAX_EXPIRY_YEARS,
): Date | null {
  if (value === null || value === undefined) return null;
  const at = new Date(value);
  const limit = new Date(now);
  limit.setUTCFullYear(limit.getUTCFullYear() + maxYears);
  if (Number.isNaN(at.getTime()) || at.getTime() <= now.getTime()) {
    throw new ApiError(400, "invalid_body", "expiresAt must be in the future.");
  }
  if (at.getTime() > limit.getTime()) {
    throw new ApiError(400, "invalid_body", `expiresAt must be at most ${maxYears} years ahead.`);
  }
  return at;
}

/**
 * API keys (D-072) under /api: list, create (shown once), revoke. Every user
 * lists, makes and revokes their own personal keys; map keys and other
 * users' keys are for admins (D-085).
 */
export function apiKeyRoutes(
  keys: ApiKeyService,
  now: () => Date = () => new Date(),
): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);
  routes.use("/maps/:id/keys", adminOnly);

  async function body<T extends z.infer<typeof CreateBody>>(
    c: { req: { json(): Promise<unknown> } },
    schema: z.ZodType<T>,
  ) {
    const parsed = schema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) {
      throw new ApiError(400, "invalid_body", z.prettifyError(parsed.error));
    }
    // For a key that writes the service has a shorter limit, with its own code.
    const { access } = parsed.data as { access?: string };
    const years = access === "write" ? Number.POSITIVE_INFINITY : MAX_EXPIRY_YEARS;
    return { ...parsed.data, expiresAt: parseExpiry(parsed.data.expiresAt, now(), years) };
  }

  routes.get("/api-keys", async (c) => {
    const query = Object.fromEntries(Object.entries(c.req.query()).filter(([, v]) => v !== ""));
    const parsed = ListQuery.safeParse(query);
    if (!parsed.success) {
      return c.json({ error: "invalid_query", message: z.prettifyError(parsed.error) }, 400);
    }
    const user = c.var.user;
    const filter = user.isAdmin ? parsed.data : { ...parsed.data, ownerId: user.id };
    return c.json({ keys: await keys.list(filter) });
  });

  routes.post("/api-keys", async (c) => {
    const input = await body(c, CreatePersonalBody);
    return c.json(await keys.createPersonalKey(input, c.var.user.id), 201);
  });

  routes.post("/api-keys/:id/revoke", async (c) =>
    c.json({
      key: await keys.revoke(c.req.param("id"), c.var.user.isAdmin ? undefined : c.var.user.id),
    }),
  );

  routes.post("/maps/:id/keys", async (c) => {
    const input = await body(c, CreateBody);
    return c.json(await keys.createMapKey(c.req.param("id"), input, c.var.user.id), 201);
  });

  return routes;
}
