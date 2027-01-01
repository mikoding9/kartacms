/**
 * Making private the public maps that show a layer whole to everyone, with the
 * row rule that is being stored on it (D-225). Karta only does it when asked:
 * a rule is for one team, and whether visitors may go on seeing every row is
 * for the admin to say.
 */
import { and, asc, eq, sql } from "drizzle-orm";
import type { AuditService } from "../audit/service.js";
import { notifyCatalog } from "../catalog/notify.js";
import * as schema from "../db/schema.js";
import type { DbOrTx } from "../jobs/service.js";

/** The admin who asks, for the audit log. */
export interface MakingPrivate {
  id: string;
  email: string;
}

export interface MapRef {
  id: string;
  slug: string;
  title: string;
}

/** A public map that holds the layer and opens it (D-170): everyone reads it whole there. */
export const opensLayerSql = (layerId: string) =>
  and(
    eq(schema.maps.visibility, "public"),
    sql`${layerId}::uuid = any(${schema.maps.openedLayerIds})`,
    sql`exists (
      select 1 from ${schema.mapLayers} ml
      where ml.map_id = ${schema.maps.id} and ml.layer_id = ${layerId}::uuid
    )`,
  );

/**
 * Makes those maps private, each with its own audit entry, in the caller's
 * transaction, which holds the layer's lock: no map can begin to open the layer
 * meanwhile. As when an admin makes a map private (`setVisibility` in
 * visibility.ts): it opens nothing any more, leaves the catalogue, and someone
 * else's stays closed until an admin opens it again (D-208).
 *
 * The maps are locked after the layer, and a change to a map locks them the other
 * way round: `transact` runs this again when PostgreSQL breaks that circle.
 */
export async function makePrivateMapsOpening(
  tx: DbOrTx,
  audit: Pick<AuditService, "record">,
  layerId: string,
  rule: { teamId: string },
  admin: MakingPrivate,
): Promise<MapRef[]> {
  const m = schema.maps;
  const open = await tx
    .select({ id: m.id, slug: m.slug, title: m.title, ownerId: m.ownerId })
    .from(m)
    .where(opensLayerSql(layerId))
    .orderBy(asc(m.id))
    .for("update");
  for (const { id, title, ownerId } of open) {
    await tx
      .update(m)
      .set({
        visibility: "private",
        openedLayerIds: [],
        listed: false,
        updatedAt: new Date(),
        ...(ownerId !== null && ownerId !== admin.id ? { takenDown: true } : {}),
      })
      .where(eq(m.id, id));
    await notifyCatalog(tx, { entity: "map", id, action: "update" });
    await audit.record(
      {
        actorId: admin.id,
        actorLabel: admin.email,
        action: "set_visibility",
        entityType: "map",
        entityId: id,
        title,
        method: "PUT",
        route: "/api/layers/:id/permissions/:teamId",
        status: 200,
        details: { visibility: "private", withRowRule: { layerId, teamId: rule.teamId } },
      },
      tx,
    );
  }
  return open
    .map(({ id, slug, title }) => ({ id, slug, title }))
    .sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
}
