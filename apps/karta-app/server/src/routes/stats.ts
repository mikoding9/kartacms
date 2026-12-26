import { Hono } from "hono";
import { z } from "zod";
import type { AuthEnv, CurrentUser } from "../auth/guard.js";
import { can } from "../auth/roles.js";
import { apiErrorResponse } from "../errors.js";
import { mapActor, type UnreadableLayers } from "../maps/readable.js";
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
  /** Without it, styles count 0, and the admin figures and first steps are null. */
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
      description:
        "Uploads, current builds, exports and attachments in storage, in bytes; null for non-admins.",
    }),
    jobs: z
      .strictObject({
        running: Count,
        failed24h: Count.meta({ description: "Jobs that failed in the last 24 hours." }),
      })
      .nullable()
      .meta({ description: "Null for non-admins." }),
    firstSteps: z
      .strictObject({
        data: z.boolean().meta({ description: "Loaded a file, or added a layer another way." }),
        style: z.boolean().meta({
          description: "Made or changed a style. The one a layer starts with doesn't count.",
        }),
        map: z.boolean().meta({ description: "Made a map." }),
        share: z.boolean().meta({
          description:
            "Made a map public that still is, shared one with a team, or gave one a key.",
        }),
      })
      .nullable()
      .meta({
        description:
          "Which of a newcomer's steps the caller has done themselves; null for who can't add layers.",
      }),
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
      "Counts for the admin panel's dashboard (D-145): what the caller can read, for admins the users, storage and jobs, and for admins and publishers which first steps they have done.",
    auth: "user",
    stability: "internal",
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
    const actor = user.isAdmin ? undefined : mapActor(user, deps.unreadable);
    const [layerIds, maps] = await Promise.all([readableLayerIds(user), deps.maps.list(actor)]);
    const [styles, admin, firstSteps] = await Promise.all([
      deps.stats ? deps.stats.styleCount(layerIds) : 0,
      user.isAdmin && deps.stats ? deps.stats.admin() : undefined,
      deps.stats && can(user, "manage_layers") ? deps.stats.firstSteps(user.id) : null,
    ]);
    return c.json({
      layers: layerIds.length,
      maps: maps.length,
      styles,
      users: admin?.users ?? null,
      storageBytes: admin?.storageBytes ?? null,
      jobs: admin?.jobs ?? null,
      firstSteps,
    });
  });

  return routes;
}
