import { Hono } from "hono";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import { APP_NAME } from "../brand.js";
import { apiErrorResponse, errorJson } from "../errors.js";
import type { RouteDoc } from "../openapi/types.js";
import { REMOTE_PROTOCOLS, RemoteOptions, RemoteRuleSchema } from "../remote/options.js";
import type { RemoteService } from "../remote/service.js";
import { type LayerPresenter, LayerSchema, presentChanged } from "./layers.js";

const protocol = z
  .enum(REMOTE_PROTOCOLS as [string, ...string[]])
  .transform((p) => p as (typeof REMOTE_PROTOCOLS)[number]);
const url = z.string().trim().min(1).max(4000);
// At most 10 each is the service's check (invalid_rules), with a plain message.
const rules = z.array(RemoteRuleSchema).max(50);
const secret = z.string().min(1).max(4000);

const ProbeBody = z.strictObject({
  protocol,
  url,
  options: RemoteOptions.optional(),
  proxy: z.boolean().optional(),
  headerRules: rules.optional(),
  queryRules: rules.optional(),
  secret: secret.optional(),
  layerId: z.uuid().optional(),
});

const CreateBody = z.strictObject({
  title: z.string().trim().min(1).max(200),
  protocol,
  url,
  options: RemoteOptions.default({}),
  proxy: z.boolean().default(false),
  headerRules: rules.default([]),
  queryRules: rules.default([]),
  secret: secret.optional(),
});

const PatchBody = z.strictObject({
  url: url.optional(),
  options: RemoteOptions.optional(),
  proxy: z.boolean().optional(),
  headerRules: rules.optional(),
  queryRules: rules.optional(),
  secret: secret.nullable().optional(),
});

/** A zod error without the values sent: a secret never comes back in a message. */
function invalidBody(error: z.ZodError) {
  const problems = error.issues.slice(0, 10).map((i) => {
    const path = i.path.join(".") || "body";
    return path === "secret"
      ? "secret: must be a string of 1 to 4000 characters"
      : `${path}: ${i.message}`;
  });
  return errorJson("invalid_body", problems.join("\n"));
}

/**
 * Remote layers (D-091), under /api. Admins only: the /api guards refuse
 * other users' changes, and the probe is a POST.
 */
export function remoteRoutes(service: RemoteService, present: LayerPresenter): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);

  const adminRequired = errorJson("admin_required", "Only admins can do this.");

  routes.post("/remote/probe", async (c) => {
    if (!c.var.user.isAdmin) return c.json(adminRequired, 403);
    const body = ProbeBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    return c.json(await service.probe(body.data));
  });

  routes.post("/layers/remote", async (c) => {
    if (!c.var.user.isAdmin) return c.json(adminRequired, 403);
    const body = CreateBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    const { layer, probe, warnings } = await service.create(body.data);
    return c.json(
      { layer: await presentChanged(present, layer, c.var.user), probe, warnings },
      201,
    );
  });

  routes.patch("/layers/:id/remote", async (c) => {
    if (!c.var.user.isAdmin) return c.json(adminRequired, 403);
    const body = PatchBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    const { layer, probe, warnings, removed } = await service.update(c.req.param("id"), body.data);
    return c.json({
      layer: await presentChanged(present, layer, c.var.user),
      probe,
      warnings,
      removed,
    });
  });

  return routes;
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

/** `ProbeResult`: the test connection's outcome. */
const ProbeResultSchema = z
  .strictObject({
    ok: z.boolean(),
    status: z.number().int().optional().meta({ description: "The remote server's HTTP status." }),
    contentType: z.string().optional(),
    bytes: z.number().int().optional(),
    ms: z.number().int().meta({ description: "How long it took, in milliseconds." }),
    message: z.string().meta({ description: "What happened, for people." }),
  })
  .meta({ description: "The outcome of a test request to the source." });

const WmsLayerSchema = z.strictObject({
  name: z.string(),
  title: z.string(),
  styles: z.array(z.strictObject({ name: z.string(), title: z.string() })),
  supports3857: z.boolean().meta({ description: "Offered in EPSG:3857 (Web Mercator)." }),
  bounds: z.tuple([z.number(), z.number(), z.number(), z.number()]).nullable(),
});

/** `Derived`: what the probe found, and what a layer would be created from. */
const DerivedSchema = z.strictObject({
  kind: z.enum(["raster", "vector"]),
  urlTemplate: z.string(),
  options: RemoteOptions,
  layers: z.array(WmsLayerSchema).optional().meta({ description: "WMS: the service's layers." }),
  formats: z.array(z.string()).optional().meta({ description: "WMS: its GetMap formats." }),
  sourceLayers: z
    .array(z.string())
    .optional()
    .meta({ description: "Vector sources: the source layers found." }),
});

const warnings = z.array(z.string()).meta({
  description: "With the proxy off, a failed test is a warning, and the layer is saved anyway.",
});

const sourceErrors = [
  {
    status: 400,
    code: "invalid_url",
    when: "The address is not an http(s) URL, holds credentials or `{secret}`, or a tile template lacks {z}, {x} and {y}.",
  },
  {
    status: 400,
    code: "proxy_required",
    when: "Header rules, query rules or a secret without the proxy.",
  },
  {
    status: 400,
    code: "invalid_rules",
    when: "More than 10 rules of a kind, a header that cannot be set, control characters, or `{secret}` without a secret.",
  },
] as const;
const secretNeeded = {
  status: 400,
  code: "secret_needed",
  when: "The address, or its tiles, are on another server than the one the stored secret was entered for, and a rule uses it: send the secret again (D-223).",
} as const;
const layerErrors = [
  ...sourceErrors,
  {
    status: 400,
    code: "secret_host_unconfirmed",
    when: "A rule uses the secret, and the TileJSON's tiles are on another server, named in `origin`. Send that as `options.secretOrigin` if it may get the secret (D-223).",
  },
  {
    status: 400,
    code: "secret_over_http",
    when: "A rule uses the secret, the TileJSON is https and its tiles are http.",
  },
  {
    status: 400,
    code: "probe_failed",
    when: "With the proxy on, the test connection failed; `probe` says how.",
  },
  {
    status: 400,
    code: "invalid_options",
    when: "A WMS layer without `options.wmsLayers`, or a vector source without source layers.",
  },
  {
    status: 409,
    code: "secrets_key_missing",
    when: "A secret is involved, and the server has no `KARTA_SECRETS_KEY`.",
  },
] as const;
const secretUnreadable = {
  status: 409,
  code: "secret_unreadable",
  when: "The stored secret cannot be decrypted with the current keys: set it again.",
} as const;
const notRemote = {
  status: 409,
  code: "layer_not_remote",
  when: "The layer is not a remote layer.",
} as const;
const layerNotFound = { status: 404, code: "layer_not_found", when: "No such layer." } as const;

export const remoteDocs: RouteDoc[] = [
  {
    method: "post",
    path: "/remote/probe",
    operationId: "probeRemoteSource",
    tag: "Remote sources",
    summary: "Test a remote source",
    description:
      "Sends a test request to the source, through the proxy's checks (D-094), and says what a layer made from it would be. Stores nothing. With `layerId` and no `secret`, the layer's stored secret is used, for an address on the same server.",
    auth: "admin",
    stability: "internal",
    body: ProbeBody,
    responses: {
      200: {
        description: "The outcome, and what was derived from the source.",
        schema: z.strictObject({ probe: ProbeResultSchema, derived: DerivedSchema }),
      },
    },
    errors: [
      ...sourceErrors,
      secretNeeded,
      { ...notRemote, when: "`layerId` is not a remote layer." },
      { status: 422, code: "layer_not_found", when: "No layer with the id in `layerId`." },
      {
        status: 409,
        code: "secrets_key_missing",
        when: "The stored secret is needed, and the server has no `KARTA_SECRETS_KEY`.",
      },
      secretUnreadable,
    ],
  },
  {
    method: "post",
    path: "/layers/remote",
    operationId: "createRemoteLayer",
    tag: "Remote sources",
    summary: "Add a remote layer",
    description: [
      "Tests the source, then makes a private layer from it, with a starting style (D-091).",
      "",
      `- With \`proxy: true\`, tiles go through ${APP_NAME}, which adds the header and query rules and the secret (D-092). The test must pass.`,
      "- With the proxy off, browsers read the source directly; a failed test is only a warning.",
      "- The secret is stored encrypted and never returned (D-093). Use it in rule values as `{secret}`. It goes to the server of `url`, and to another one only if `options.secretOrigin` names it.",
    ].join("\n"),
    auth: "admin",
    stability: "stable",
    body: CreateBody,
    bodyExamples: {
      "XYZ raster tiles": {
        title: "OpenTopoMap",
        protocol: "xyz",
        url: "https://tile.opentopomap.org/{z}/{x}/{y}.png",
        options: { maxZoom: 17, attribution: "© OpenTopoMap (CC-BY-SA)" },
      },
      "WMS through the proxy, with a key": {
        title: "Land cover",
        protocol: "wms",
        url: "https://maps.example.org/wms",
        options: { wmsLayers: ["landcover"] },
        proxy: true,
        queryRules: [{ name: "apikey", value: "{secret}" }],
        secret: "s3cr3t-key",
      },
    },
    responses: {
      201: {
        description: "The new layer, the test's outcome and any warnings.",
        schema: z.strictObject({ layer: LayerSchema, probe: ProbeResultSchema, warnings }),
      },
    },
    errors: [{ status: 400, code: "invalid_body", when: "The title is empty." }, ...layerErrors],
  },
  {
    method: "patch",
    path: "/layers/:id/remote",
    operationId: "updateRemoteSource",
    tag: "Remote sources",
    summary: "Change a remote layer's source",
    description:
      "Changes the given fields, then tests the source as when adding. `secret: null` removes the secret. Switching the proxy off removes the rules and the secret, and an address on another server removes the secret; `removed` names what went. The protocol cannot change, nor the kind of tiles. No revision bump: nothing of a remote layer is cached.",
    auth: "admin",
    stability: "stable",
    params: { id: "The layer's id." },
    body: PatchBody,
    responses: {
      200: {
        description: "The layer, the test's outcome, warnings, and what was removed.",
        schema: z.strictObject({
          layer: LayerSchema,
          probe: ProbeResultSchema,
          warnings,
          removed: z.array(z.enum(["headerRules", "queryRules", "secret"])),
        }),
      },
    },
    errors: [
      ...layerErrors,
      secretNeeded,
      notRemote,
      {
        status: 400,
        code: "kind_changed",
        when: "The source now gives vector tiles for a raster layer, or the reverse.",
      },
      layerNotFound,
      secretUnreadable,
    ],
  },
];
