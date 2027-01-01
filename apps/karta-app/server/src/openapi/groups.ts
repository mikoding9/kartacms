/**
 * The two generated documents (D-108): every route file's descriptions,
 * gathered by group. A new route file adds its `…Docs` here; the coverage test
 * fails until it does.
 */

import { z } from "zod";
import { APP_NAME } from "../brand.js";
import { agentDocs } from "../routes/agents.js";
import { apiKeyDocs } from "../routes/api-keys.js";
import { assetDocs } from "../routes/assets.js";
import { attachmentImportDocs } from "../routes/attachment-imports.js";
import { attachmentDocs } from "../routes/attachments.js";
import { auditDocs } from "../routes/audit.js";
import { backgroundDocs } from "../routes/background.js";
import { basemapDocs } from "../routes/basemaps.js";
import { catalogueDocs } from "../routes/catalogue.js";
import { eventDocs } from "../routes/events.js";
import { exportDocs } from "../routes/exports.js";
import { itemDocs } from "../routes/items.js";
import { jobDocs } from "../routes/jobs.js";
import { layerFieldDocs } from "../routes/layer-fields.js";
import { layerDocs } from "../routes/layers.js";
import { mapDraftDocs } from "../routes/map-drafts.js";
import { mapImageDocs } from "../routes/map-images.js";
import { mapVersionDocs } from "../routes/map-versions.js";
import { mapDocs } from "../routes/maps.js";
import { mcpDocs } from "../routes/mcp.js";
import { pubDocs } from "../routes/pub.js";
import { recipeDocs } from "../routes/recipes.js";
import { remoteDocs } from "../routes/remote.js";
import { sampleDocs } from "../routes/sample.js";
import { scheduleDocs } from "../routes/schedules.js";
import { settingsDocs } from "../routes/settings.js";
import { statsDocs } from "../routes/stats.js";
import { storageDocs } from "../routes/storage.js";
import { styleDocs } from "../routes/styles.js";
import { tableEditingDocs } from "../routes/table-editing.js";
import { teamDocs } from "../routes/teams.js";
import { thumbnailDocs } from "../routes/thumbnails.js";
import { tileTokenDocs } from "../routes/tile-tokens.js";
import { uploadDocs } from "../routes/uploads.js";
import { userDocs } from "../routes/users.js";
import { webhookDocs } from "../routes/webhooks.js";
import { VERSION } from "../version.js";
import { authDocs } from "./auth-docs.js";
import { buildDocument } from "./document.js";
import { Timestamp } from "./schemas.js";
import type { DocGroup, RouteDoc } from "./types.js";

const storageHealth = z
  .object({
    status: z.enum(["checking", "ok", "refused", "unreachable"]),
    refused: z.array(z.string()).meta({
      description: "What the key may not do though Karta needs it, such as `write uploads/`.",
    }),
  })
  .optional()
  .meta({
    description:
      "The rights of the server's storage key (D-221), checked at the start, more often while something is wrong, and every hour. The rest of the server works without them, so `status` stays `ok`.",
  });

/** `GET /api/health` and `GET /pub/health`. */
const healthDoc = (prefix: "/api" | "/pub"): RouteDoc => ({
  method: "get",
  path: "/health",
  operationId: prefix === "/api" ? "apiHealth" : "pubHealth",
  tag: "Service",
  summary: "Health check",
  description:
    prefix === "/api"
      ? 'Answers while the server runs. `version` is the release version (D-110); `email` says whether this server sends email (D-120), so the sign-in page can offer "Forgot password?"; `sso` names the single sign-on provider, or is null (D-137); `catalogue` is the public catalogue when it is on, so the sign-in page can link to it, or null (D-148); `storage` says whether the storage key may do what Karta needs (D-221); `hatchetToken` says when the token for the job service needs a new one (D-223).'
      : "For replicas that serve only /ogc and /pub. `catalog` is `reconnecting` while the catalog's change feed is down; its 60-second refresh still applies. `storage` says whether the storage key may do what Karta needs (D-221).",
  auth: "public",
  stability: "stable",
  responses: {
    200: {
      description: "The server is up.",
      schema:
        prefix === "/api"
          ? z.object({
              status: z.literal("ok"),
              version: z.string(),
              email: z.boolean(),
              sso: z
                .object({
                  type: z.enum(["oidc", "github", "oauth2"]),
                  name: z.string(),
                  createsAccounts: z.boolean().meta({
                    description: "Signing in makes an account for someone who has none.",
                  }),
                })
                .nullable()
                .meta({
                  description:
                    "Sign-in through this provider: POST /api/auth/sign-in/social with `type` as the provider.",
                }),
              catalogue: z.object({ title: z.string().nullable() }).nullable().meta({
                description: "The public catalogue at /explore, with its title; null when off.",
              }),
              storage: storageHealth,
              hatchetToken: z
                .object({
                  status: z.enum(["expires_soon", "expired"]),
                  expiresAt: Timestamp,
                })
                .nullable()
                .meta({
                  description:
                    "From 30 days before the server's token for Hatchet ends (D-223); null before, and for a token without an end. After it no job starts, but the rest works, so `status` stays `ok`.",
                }),
            })
          : z.object({
              status: z.literal("ok"),
              catalog: z.enum(["listening", "reconnecting"]),
              storage: storageHealth,
            }),
    },
  },
});

/** `GET /api/metrics`, mounted in app.ts: every role has it, also one without /api. */
const metricsDoc: RouteDoc = {
  method: "get",
  path: "/metrics",
  operationId: "metrics",
  tag: "Service",
  summary: "Metrics for Prometheus",
  description:
    "For whoever runs the server (D-183): there only when `KARTA_METRICS_TOKEN` is set, and only with that token as `Authorization: Bearer`. The numbers are this replica's own, except those of jobs, schedules and webhooks. See the operations guide.",
  auth: "public",
  stability: "stable",
  responses: {
    200: {
      description: "The Prometheus text format, version 0.0.4.",
      contentType: "text/plain",
    },
  },
  errors: [{ status: 401, code: "invalid_token", when: "No metrics token, or a wrong one." }],
};

/** `GET /api/openapi.json` and `GET /pub/openapi.json`. */
const documentDoc = (prefix: "/api" | "/pub"): RouteDoc => ({
  method: "get",
  path: "/openapi.json",
  operationId: prefix === "/api" ? "apiOpenApi" : "pubOpenApi",
  tag: "Service",
  summary: "This document",
  description: "The OpenAPI 3.1 document of these routes, generated from the code (D-109).",
  auth: "public",
  stability: "stable",
  responses: {
    200: { description: "An OpenAPI 3.1 document.", schema: z.record(z.string(), z.unknown()) },
  },
});

export const API_GROUP: DocGroup = {
  prefix: "/api",
  title: `${APP_NAME} admin API`,
  description: [
    "The API behind the admin panel: layers, styles, maps, uploads, jobs, users, teams, API keys and exports.",
    "",
    "- **Sign in** with `POST /api/auth/sign-in/email`; the session cookie then authenticates every call. Changes must come from the app's own origin.",
    "- **Or send an API key**, from a script: `Authorization: Bearer karta_…` (D-172). Each operation says which key it takes: any personal key, one with write access, or none. A key never opens data to others, manages people, teams, permissions or keys, or reads the audit log. A bad key is `401 invalid_api_key`, and too many from one address are `429 rate_limited`. `?api_key=` is refused here with `400 api_key_in_url`.",
    "- **Tiles and features** are not here: they are on `/ogc` (OGC API) and `/pub`. Get a tile token for them with `POST /api/tile-tokens`, from a session or an API key.",
    "- **Errors** are JSON: `{error, message}`. Branch on `error`, a stable code; `message` is for people.",
    "- **A temporary password** (D-259): while `GET /api/me` says `mustChangePassword`, every other operation answers `403 password_change_required`, to the person's API keys too. They choose their own password in the panel, or with `POST /api/auth/change-password` and `{currentPassword, newPassword}`.",
    "- Operations marked **Stable** are part of the [API promise](https://kartacms.com/docs/reference/api-stability/): from version 1.0.0 on, they change in a way that breaks a script only with a new major version. Those marked **Experimental** are new: try them, but they may change in any version. Those marked **Internal** serve the admin panel and may change without notice.",
  ].join("\n"),
  tags: [
    { name: "Service", description: "Health and this document." },
    {
      name: "Authentication",
      description: "Signing in and out. There is no sign-up: admins invite users.",
    },
    {
      name: "Account",
      description: "The signed-in user, and the invitation and password-reset links.",
    },
    {
      name: "Layers",
      description:
        "Layers: registering PostGIS tables, settings, serving modes, builds and permissions.",
    },
    {
      name: "Recipes",
      description:
        "Layers made from other layers, step by step, and made again when those change. Experimental.",
    },
    {
      name: "Items",
      description:
        "A layer's features as JSON, with the caller's row rules applied; editing them, their photos and PDFs, and the edit log.",
    },
    {
      name: "Remote sources",
      description:
        "Layers served from elsewhere: XYZ, TileJSON, PMTiles, WMS and more, optionally through the proxy.",
    },
    { name: "Styles", description: "A layer's styles: MapLibre style layers, with one default." },
    {
      name: "Maps",
      description: "Maps: layers in order, with their styles, visibility and the basemap.",
    },
    { name: "Basemaps", description: "Background maps a map can sit on." },
    { name: "Sprites and fonts", description: "Icon sets and fonts for styles." },
    {
      name: "Uploads",
      description: "Uploading files in parts, straight to storage, then loading them as layers.",
    },
    {
      name: "Jobs",
      description:
        "Background work: loading uploads, builds, exports. The job record is the source of truth.",
    },
    { name: "Exports", description: "Downloading a layer as a file." },
    { name: "API keys", description: "Keys for scripts and sites, exchanged for tile tokens." },
    {
      name: "Tile tokens",
      description: "Short-lived tokens for /ogc and /pub, from a session or an API key.",
    },
    { name: "Users", description: "Users, invitations and password resets. Admins only." },
    {
      name: "Teams",
      description: "Teams, which layer permissions, row rules and map shares are given to.",
    },
    {
      name: "Webhooks",
      description: "Addresses that are told what changed, and what was sent to them. Admins only.",
    },
    {
      name: "Settings",
      description: "Instance settings, such as the public catalogue. Admins only.",
    },
    { name: "Audit log", description: "Who changed what, and sign-ins. Admins only." },
  ],
  // A getter: routes/pub.ts imports this module, so the lists are read on first use.
  get routes(): RouteDoc[] {
    return [
      healthDoc("/api"),
      metricsDoc,
      documentDoc("/api"),
      ...mcpDocs,
      ...agentDocs,
      ...authDocs,
      ...userDocs,
      ...layerDocs,
      ...recipeDocs,
      ...scheduleDocs,
      ...tableEditingDocs,
      ...layerFieldDocs,
      ...itemDocs,
      ...attachmentDocs,
      ...attachmentImportDocs,
      ...remoteDocs,
      ...styleDocs,
      ...mapDocs,
      ...mapDraftDocs,
      ...mapVersionDocs,
      ...basemapDocs,
      ...assetDocs,
      ...uploadDocs,
      ...jobDocs,
      ...eventDocs,
      ...exportDocs,
      ...apiKeyDocs,
      ...tileTokenDocs,
      ...teamDocs,
      ...webhookDocs,
      ...settingsDocs,
      ...auditDocs,
      ...thumbnailDocs,
      ...mapImageDocs,
      ...sampleDocs,
      ...statsDocs,
      ...backgroundDocs,
      ...storageDocs,
    ];
  },
};

export const PUB_GROUP: DocGroup = {
  prefix: "/pub",
  title: `${APP_NAME} public delivery`,
  description: [
    `${APP_NAME}'s own delivery endpoints, beside the OGC API on \`/ogc\`: assembled map styles, sprites, glyphs, data-raster tiles, file redirects, the remote-layer proxy, the viewer's search and the public catalogue.`,
    "",
    "Public layers and maps need no credentials. Private ones take a tile token from `POST /api/tile-tokens`, as `Authorization: Bearer` or `?token=`.",
    "",
    "All of it is part of the [API promise](https://kartacms.com/docs/reference/api-stability/), which holds from version 1.0.0 on.",
  ].join("\n"),
  tags: [
    { name: "Service", description: "Health and this document." },
    { name: "Styles", description: "Assembled MapLibre styles of maps and layers, ready to load." },
    {
      name: "Sprites and glyphs",
      description: "The icon sprites and font glyphs those styles name.",
    },
    {
      name: "Raster data",
      description: "Tiles of data rasters, with their values encoded in RGB.",
    },
    { name: "Files", description: "Published files: a redirect to a signed storage URL." },
    {
      name: "Map numbers",
      description: "What the numbers, charts and filters on a map's page show.",
    },
    {
      name: "Search",
      description:
        "The shared map viewer's search: a map's features, and places from the operator's geocoder.",
    },
    { name: "Attachments", description: "The photos and PDFs on a layer's features." },
    {
      name: "Catalogue",
      description:
        "The public catalogue of public maps and layers, while an admin has it on, and their thumbnails.",
    },
  ],
  get routes(): RouteDoc[] {
    return [healthDoc("/pub"), documentDoc("/pub"), ...pubDocs, ...catalogueDocs];
  },
};

const cache = new Map<string, Record<string, unknown>>();

/** The group's document for this deployment's public URL, built once. */
export function groupDocument(group: DocGroup, publicAppUrl: string): Record<string, unknown> {
  const key = `${group.prefix} ${publicAppUrl}`;
  let doc = cache.get(key);
  if (!doc) {
    doc = buildDocument(group, { version: VERSION, publicAppUrl });
    cache.set(key, doc);
  }
  return doc;
}
