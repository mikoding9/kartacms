/**
 * The locks of a change to a map, taken in one order: the person who asks, their
 * teams, the map, its layers (see service.ts).
 */
import { asc, eq, inArray } from "drizzle-orm";
import * as schema from "../db/schema.js";
import { isAdminNow } from "../permissions/manage.js";
import { mapNotFound } from "./errors.js";
import { type MapActor, type MapRow, type Tx, UUID } from "./types.js";

/** The actor as they are now, locked: an admin by their session may be one no more. */
export async function lockActor(
  tx: Tx,
  actor: MapActor | undefined,
): Promise<MapActor | undefined> {
  return actor && { ...actor, isAdmin: await isAdminNow(tx, actor) };
}

/**
 * Locks the map for a change by the actor, and gives them back as they are now.
 * What D-170 depends on is held with it, so the answer stays true until the
 * change is stored: first the person and, for a non-admin, their teams; then
 * the map; and with `layers`, or for a non-admin's public map, its layers and
 * those in `adding`, whose visibility and permissions change only under their
 * row's lock. Layers come before the map's list of them is rewritten, as when
 * one is deleted.
 */
export async function lockFor(
  tx: Tx,
  id: string,
  actor: MapActor | undefined,
  { layers = false, adding = [] }: { layers?: boolean; adding?: readonly string[] } = {},
): Promise<{ row: MapRow; by: MapActor | undefined }> {
  const by = await lockActor(tx, actor);
  const isAdmin = !by || by.isAdmin;
  if (!isAdmin) {
    await tx
      .select({ id: schema.teams.id })
      .from(schema.teams)
      .where(
        inArray(
          schema.teams.id,
          tx
            .select({ id: schema.teamMembers.teamId })
            .from(schema.teamMembers)
            .where(eq(schema.teamMembers.userId, by.id)),
        ),
      )
      .orderBy(asc(schema.teams.id))
      .for("key share");
  }
  const row = await lockMap(tx, id);
  const mayChange = isAdmin || row.ownerId === by.id;
  if (mayChange && (layers || (!isAdmin && row.visibility === "public"))) {
    const on = await tx
      .select({ id: schema.mapLayers.layerId })
      .from(schema.mapLayers)
      .where(eq(schema.mapLayers.mapId, id));
    const ids = [...new Set([...on.map((l) => l.id), ...adding.filter((l) => UUID.test(l))])];
    if (ids.length > 0) {
      await tx
        .select({ id: schema.layers.id })
        .from(schema.layers)
        .where(inArray(schema.layers.id, ids))
        .orderBy(asc(schema.layers.id))
        .for("share");
    }
  }
  return { row, by };
}

async function lockMap(tx: Tx, id: string): Promise<MapRow> {
  if (!UUID.test(id)) throw mapNotFound(id);
  const [row] = await tx.select().from(schema.maps).where(eq(schema.maps.id, id)).for("update");
  if (!row) throw mapNotFound(id);
  return row;
}
