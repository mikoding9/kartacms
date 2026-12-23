import { Hono } from "hono";
import { z } from "zod";
import type { AuthEnv, CurrentUser } from "../auth/guard.js";
import { apiErrorResponse } from "../errors.js";
import type { UnreadableLayers } from "../maps/readable.js";
import type { MapService } from "../maps/service.js";
import type { RouteDoc } from "../openapi/types.js";
import type { PermissionService } from "../permissions/service.js";
import type { LayerRegistry } from "../registry/layers.js";
import type { StatsService } from "../stats/service.js";

export interface StatsDeps {
  registry: Pick<LayerRegistry, "list">;
  /** Without it a non-admin reads no layer, as on /api/layers. */
  permissions?: Pick<PermissionService, "access"> | undefined;
  maps: Pick<MapService, "list">;
  unreadable: UnreadableLayers;
  /** Without it, styles count 0 and the admin figures are null. */
  stats?: StatsService | undefined;
}

const Count = z.number().int().nonnegative();

const StatsSchema = z
  .strictObject({
    layers: Count.meta({ description: "Layers the caller can read." }),
    maps: Count.meta({ description: "Maps the caller can open." }),
    styles: Count.meta({ description: "Styles of the layers the caller can read." }),
    users: Count.nullable().meta({ description: "All users; null for non-admins." }),
    storageBytes: Count.nullable().meta({
      description: "Uploads, current builds and exports in storage, in bytes; null for non-admins.",
    }),
    jobs: z
      .strictObject({
        running: Count,
        failed24h: Count.meta({ description: "Jobs that failed in the last 24 hours." }),
      })
      .nullable()
      .meta({ description: "Null for non-admins." }),
  })
  .meta({ id: "Stats" });

export const statsDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/stats",
    operationId: "getStats",
    tag: "Account",
    summary: "Dashboard figures",
    description:
      "Counts for the admin panel's dashboard (D-145): what the caller can read, and for admins the users, storage and jobs.",
    auth: "user",
    internal: true,
    responses: { 200: { description: "The figures.", schema: StatsSchema } },
  },
];

/** `GET /api/stats`: the dashboard's figures (D-145). */
export function statsRoutes(deps: StatsDeps): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);

  async function readableLayerIds(user: CurrentUser): Promise<string[]> {
    const layers = await deps.registry.list();
    if (user.isAdmin) return layers.map((l) => l.id);
    if (!deps.permissions) return [];
    const access = await deps.permissions.access(user, layers);
    return layers.filter((l) => access.has(l.id)).map((l) => l.id);
  }

  routes.get("/stats", async (c) => {
    const user = c.var.user;
    const actor = user.isAdmin
      ? undefined
      : {
          id: user.id,
          isAdmin: false,
          teamIds: user.teams.map((t) => t.id),
          unreadable: (ids: readonly string[]) => deps.unreadable(user, ids),
        };
    const [layerIds, maps] = await Promise.all([readableLayerIds(user), deps.maps.list(actor)]);
    const [styles, admin] = await Promise.all([
      deps.stats ? deps.stats.styleCount(layerIds) : 0,
      user.isAdmin && deps.stats ? deps.stats.admin() : undefined,
    ]);
    return c.json({
      layers: layerIds.length,
      maps: maps.length,
      styles,
      users: admin?.users ?? null,
      storageBytes: admin?.storageBytes ?? null,
      jobs: admin?.jobs ?? null,
    });
  });

  return routes;
}
