import { attributeKind } from "@karta/job-types/row-rule";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import { featureIdOf } from "../data/query.js";
import type { DataService } from "../data/service.js";
import { ApiError, apiErrorResponse } from "../errors.js";
import { isExportable } from "../exports/access.js";
import { jobToJson } from "../jobs/service.js";
import type { RouteDoc } from "../openapi/types.js";
import type { PermissionService } from "../permissions/service.js";
import type { Layer, LayerRegistry, RasterBuildJson } from "../registry/layers.js";
import { RasterSettings } from "../registry/raster.js";
import { type RemoteService, remoteJson } from "../remote/service.js";

const RegisterBody = z.strictObject({
  schema: z.string().min(1),
  table: z.string().min(1),
  geometryColumn: z.string().min(1).optional(),
  primaryKey: z.string().min(1).optional(),
  title: z.string().max(200).optional(),
});

const nullableText = (max: number) =>
  z
    .string()
    .max(max)
    .transform((v) => v.trim() || null)
    .nullable()
    .optional();

const UpdateBody = z.strictObject({
  title: z.string().max(200).optional(),
  description: nullableText(5000),
  attribution: nullableText(1000),
  licence: nullableText(200),
  visibility: z.enum(["public", "private"]).optional(),
  minZoom: z.number().int().optional(),
  maxZoom: z.number().int().optional(),
  mode: z.enum(["live", "cached", "published"]).optional(),
  // Range and whole seconds are the registry's check (invalid_cache_max_age).
  cacheMaxAgeSeconds: z.number().optional(),
  // D-086: a switch to cached or public removes row rules only when allowed.
  dropRowRules: z.boolean().optional(),
  wholeLayerRead: z.array(z.uuid()).max(1000).optional(),
  // D-089, D-088: checked against the data service's candidates below.
  featureIdColumn: z.string().min(1).max(63).nullable().optional(),
  timeAttribute: z.string().min(1).max(63).nullable().optional(),
});

// Range and whole numbers are the registry's check (invalid_max_zoom).
const PublishBody = z.strictObject({
  maxZoom: z.number().optional(),
  dropRowRules: z.boolean().optional(),
  wholeLayerRead: z.array(z.uuid()).max(1000).optional(),
});

/** Reprocess of a raster layer (D-103): the settings, checked against its inspection. */
const ReprocessBody = z.strictObject({ settings: RasterSettings });

const PermissionBody = z.strictObject({
  // Checked against the layer's attributes by validateRowRule (invalid_row_rule).
  rowFilter: z
    .unknown()
    .refine((v) => v !== undefined, "rowFilter is required; null for the whole layer."),
  // The export permission beside read (D-099); absent leaves it as it is.
  export: z.boolean().optional(),
});

/** Stands in when no permission service is given: nothing readable, nothing to change. */
const noPermissions: PermissionService = {
  forLayer: () =>
    Promise.reject(new ApiError(503, "unavailable", "Permissions are not served here.")),
  put: () => Promise.reject(new ApiError(503, "unavailable", "Permissions are not served here.")),
  remove: () =>
    Promise.reject(new ApiError(503, "unavailable", "Permissions are not served here.")),
  role: async () => undefined,
  readAccess: async () => new Map(),
  access: async () => new Map(),
  rolePermissions: async () => ({ permissionsByRole: new Map() }),
};

/** The layer, or undefined when there is none; other errors are thrown. */
async function findLayer(registry: Pick<LayerRegistry, "get">, id: string) {
  try {
    return await registry.get(id);
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return undefined;
    throw e;
  }
}

const unknownLayer = (id: string) => ({ error: "not_found", message: `No layer with id ${id}.` });

/** What the feature settings need from the data service (D-089, D-088). */
export type FeatureSettingsData = Pick<DataService, "featureIdCandidates" | "timeCandidates">;

/** The layer JSON: the row, with the feature id the data service uses (D-089). */
export function layerJson<T extends Layer>(layer: T): T & { effectiveFeatureId: string | null } {
  return { ...layer, effectiveFeatureId: featureIdOf(layer) ?? null };
}

const ID_KINDS = new Set(["number", "text", "uuid"]);
const INTEGER_TYPES = new Set(["smallint", "integer", "bigint"]);

/** Why a column cannot be the feature id; the candidates passed the database checks. */
function featureIdProblem(layer: Layer, column: string, candidates: readonly string[]): string {
  const attr = layer.attributes.find((a) => a.name === column);
  const options =
    candidates.length > 0 ? ` Columns that can: ${candidates.join(", ")}.` : " No column can.";
  if (!attr || column === layer.geometryColumn) {
    return `“${column}” is not a registered attribute of the layer.${options}`;
  }
  const type = attr.type.trim().toLowerCase();
  const kind = attributeKind(type);
  if (!ID_KINDS.has(kind) || (kind === "number" && !INTEGER_TYPES.has(type))) {
    return `“${column}” is ${attr.type}: a feature id must be an integer, text or uuid.${options}`;
  }
  return `“${column}” must be NOT NULL and have a unique index of its own.${options}`;
}

/**
 * GET and HEAD of one layer and what hangs off it (its styles) answer 404 to
 * a non-admin who cannot read the layer, as if it did not exist (D-085).
 */
export function layerReadGuard(
  registry: Pick<LayerRegistry, "get">,
  permissions: Pick<PermissionService, "readAccess"> = noPermissions,
) {
  return createMiddleware<AuthEnv>(async (c, next) => {
    const user = c.var.user;
    if (user.isAdmin || (c.req.method !== "GET" && c.req.method !== "HEAD")) return next();
    const id = c.req.param("id") ?? "";
    const layer = await findLayer(registry, id);
    const access = layer ? await permissions.readAccess(user, [layer]) : undefined;
    if (!layer || !access?.has(layer.id)) return c.json(unknownLayer(id), 404);
    await next();
  });
}

/**
 * Routes for the schema registry and layer permissions, under /api. Changes
 * need an admin (the /api guards). A non-admin reads only the layers their
 * role can read (D-085), each with `access`: "whole" or "rows" (null for
 * admins, who read all), and `canExport`: whether the caller may export it
 * (D-099).
 */
export function layerRoutes(
  registry: LayerRegistry,
  permissionService?: PermissionService | undefined,
  features?: FeatureSettingsData | undefined,
  remote?: Pick<RemoteService, "forLayers"> | undefined,
): Hono<AuthEnv> {
  // Without the service a non-admin reads no layer (fail closed).
  const permissions = permissionService ?? noPermissions;
  const routes = new Hono<AuthEnv>();

  /**
   * Layer JSON with `remote` for remote layers (D-091): the source for admins,
   * only the protocol and the proxy flag for others. Never the secret (D-093).
   * An uploaded raster has `build`: its current build's tile encoding, value
   * encoding and file sizes (D-102, D-103); `raster` is the row's own column.
   */
  async function withRemote<T extends Layer>(
    layers: T[],
    admin: boolean,
  ): Promise<
    (ReturnType<typeof layerJson<T>> & {
      remote?: ReturnType<typeof remoteJson>;
      build?: RasterBuildJson | null;
    })[]
  > {
    const ids = layers.filter((l) => l.sourceType === "remote").map((l) => l.id);
    const rows = remote && ids.length > 0 ? await remote.forLayers(ids) : new Map();
    const rasters = layers.some((l) => l.kind === "raster" && l.sourceType === "upload")
      ? await registry.rasterBuilds(layers)
      : new Map<string, RasterBuildJson>();
    return layers.map((l) => {
      const row = rows.get(l.id);
      const json = row ? { ...layerJson(l), remote: remoteJson(row, admin) } : layerJson(l);
      if (l.kind !== "raster" || l.sourceType !== "upload") return json;
      return { ...json, build: rasters.get(l.id) ?? null };
    });
  }
  const one = async <T extends Layer>(layer: T, admin: boolean) => {
    const [json] = await withRemote([layer], admin);
    return json ?? layerJson(layer);
  };

  routes.onError(apiErrorResponse);

  const adminRequired = (what: string) => ({
    error: "admin_required",
    message: `Only admins can ${what}.`,
  });

  // PostGIS tables the app's role can read, with what registration needs to know.
  routes.get("/sources/postgis", async (c) => c.json({ tables: await registry.listSources() }));

  routes.get("/layers", async (c) => {
    const user = c.var.user;
    const layers = await registry.list();
    if (user.isAdmin) {
      return c.json({
        layers: (await withRemote(layers, true)).map((l) => ({
          ...l,
          access: null,
          canExport: isExportable(l),
        })),
      });
    }
    const access = await permissions.access(user, layers);
    const readable = layers.filter((l) => access.has(l.id));
    return c.json({
      layers: (await withRemote(readable, false)).map((l) => ({
        ...l,
        access: access.get(l.id)?.read,
        canExport: access.get(l.id)?.export ?? false,
      })),
    });
  });

  routes.post("/layers", async (c) => {
    const body = RegisterBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) {
      return c.json({ error: "invalid_body", message: z.prettifyError(body.error) }, 400);
    }
    return c.json({ layer: layerJson(await registry.registerTable(body.data)) }, 201);
  });

  routes.get("/layers/:id", async (c) => {
    const user = c.var.user;
    const id = c.req.param("id");
    if (user.isAdmin) {
      const layer = await registry.get(id);
      return c.json({
        layer: { ...(await one(layer, true)), access: null, canExport: isExportable(layer) },
      });
    }
    // Unknown and unreadable look the same (D-085).
    const layer = await findLayer(registry, id);
    const access = layer ? (await permissions.access(user, [layer])).get(layer.id) : undefined;
    if (!layer || !access) return c.json(unknownLayer(id), 404);
    return c.json({
      layer: { ...(await one(layer, false)), access: access.read, canExport: access.export },
    });
  });

  routes.patch("/layers/:id", async (c) => {
    const body = UpdateBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) {
      return c.json({ error: "invalid_body", message: z.prettifyError(body.error) }, 400);
    }
    const id = c.req.param("id");
    const changes = { ...body.data };
    const { featureIdColumn, timeAttribute } = changes;
    if (featureIdColumn !== undefined || timeAttribute !== undefined) {
      // Admins only, as every layer change (the /api guards); checked here too.
      if (!c.var.user.isAdmin) return c.json(adminRequired("change feature settings"), 403);
      const layer = await registry.get(id);
      if (featureIdColumn !== undefined && featureIdColumn !== null) {
        if (featureIdColumn === layer.primaryKey) {
          // The default: stored as null, so it follows the primary key (D-089).
          changes.featureIdColumn = null;
        } else {
          const candidates = features ? await features.featureIdCandidates(layer) : [];
          if (!candidates.includes(featureIdColumn)) {
            return c.json(
              {
                error: "invalid_feature_id_column",
                message: featureIdProblem(layer, featureIdColumn, candidates),
              },
              400,
            );
          }
        }
      }
      if (timeAttribute !== undefined && timeAttribute !== null) {
        const candidates = features ? await features.timeCandidates(layer) : [];
        if (!candidates.includes(timeAttribute)) {
          return c.json(
            {
              error: "invalid_time_attribute",
              message:
                `“${timeAttribute}” cannot be the time attribute: it must be a registered date or timestamp attribute.` +
                (candidates.length > 0 ? ` Attributes that can: ${candidates.join(", ")}.` : ""),
            },
            400,
          );
        }
      }
    }
    return c.json({
      layer: await one(await registry.update(id, changes, c.var.user.id), c.var.user.isAdmin),
    });
  });

  // The feature id and time attribute settings (D-088, D-089), admins only.
  routes.get("/layers/:id/feature-settings", async (c) => {
    if (!c.var.user.isAdmin) return c.json(adminRequired("see feature settings"), 403);
    const layer = await registry.get(c.req.param("id"));
    const [idCandidates, timeCandidates] = features
      ? await Promise.all([features.featureIdCandidates(layer), features.timeCandidates(layer)])
      : [[], []];
    return c.json({
      featureIdColumn: layer.featureIdColumn,
      timeAttribute: layer.timeAttribute,
      effectiveFeatureId: featureIdOf(layer) ?? null,
      idCandidates,
      timeCandidates,
    });
  });

  routes.delete("/layers/:id", async (c) => {
    await registry.remove(c.req.param("id"), c.var.user.id);
    return c.body(null, 204);
  });

  // The refresh action (D-051): bumps the revision so clients and caches refetch.
  routes.post("/layers/:id/refresh", async (c) =>
    c.json({
      layer: await one(await registry.refresh(c.req.param("id"), c.var.user.id), true),
    }),
  );

  // The tile cache (D-075, D-076). Admins only, reads included: the guard
  // lets any signed-in user read, so the statistics check it here.
  routes.get("/layers/:id/cache", async (c) => {
    if (!c.var.user.isAdmin) {
      return c.json(
        { error: "admin_required", message: "Only admins can see the tile cache." },
        403,
      );
    }
    return c.json({ cache: await registry.cacheStats(c.req.param("id")) });
  });

  // Emptying the cache only frees space: tiles are drawn again on request.
  routes.delete("/layers/:id/cache", async (c) => {
    const job = await registry.emptyCache(c.req.param("id"), c.var.user.id);
    return c.json({ job: jobToJson(job) }, 202);
  });

  // Published mode (D-078): a build job publishes the layer when it succeeds.
  routes.post("/layers/:id/publish", async (c) => {
    const text = await c.req.text();
    let raw: unknown = {};
    if (text.trim() !== "") {
      try {
        raw = JSON.parse(text);
      } catch {
        raw = undefined;
      }
    }
    const body = PublishBody.safeParse(raw);
    if (!body.success) {
      return c.json({ error: "invalid_body", message: z.prettifyError(body.error) }, 400);
    }
    const job = await registry.publish(c.req.param("id"), body.data, c.var.user.id);
    return c.json({ job: jobToJson(job) }, 202);
  });

  // Permissions (D-083), admins only, reads included.
  routes.get("/layers/:id/permissions", async (c) => {
    if (!c.var.user.isAdmin) return c.json(adminRequired("see permissions"), 403);
    return c.json(await permissions.forLayer(c.req.param("id")));
  });

  routes.put("/layers/:id/permissions/:roleId", async (c) => {
    if (!c.var.user.isAdmin) return c.json(adminRequired("change permissions"), 403);
    const body = PermissionBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) {
      return c.json({ error: "invalid_body", message: z.prettifyError(body.error) }, 400);
    }
    const permission = await permissions.put(
      c.req.param("id"),
      c.req.param("roleId"),
      body.data.rowFilter,
      body.data.export,
    );
    return c.json({ permission });
  });

  routes.delete("/layers/:id/permissions/:roleId", async (c) => {
    if (!c.var.user.isAdmin) return c.json(adminRequired("change permissions"), 403);
    await permissions.remove(c.req.param("id"), c.req.param("roleId"));
    return c.body(null, 204);
  });

  // Reprocess an uploaded raster with new settings (D-103), admins only.
  routes.post("/layers/:id/reprocess", async (c) => {
    if (!c.var.user.isAdmin) return c.json(adminRequired("reprocess rasters"), 403);
    const body = ReprocessBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) {
      return c.json({ error: "invalid_body", message: z.prettifyError(body.error) }, 400);
    }
    const job = await registry.reprocess(c.req.param("id"), body.data.settings, c.var.user.id);
    return c.json({ job: jobToJson(job) }, 202);
  });

  // The layer's builds and the build job to show. Admins only, like the cache.
  routes.get("/layers/:id/builds", async (c) => {
    if (!c.var.user.isAdmin) {
      return c.json({ error: "admin_required", message: "Only admins can see builds." }, 403);
    }
    return c.json(await registry.builds(c.req.param("id")));
  });

  return routes;
}

/** OpenAPI descriptions of this file's routes (D-109); see src/openapi/types.ts. */
export const layerDocs: RouteDoc[] = [];
