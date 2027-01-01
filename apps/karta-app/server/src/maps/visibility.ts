/**
 * What a map opens to everyone (D-071, D-170, D-208): making it public or private,
 * listing it, and the layers a public map opens. Who may is in access.ts.
 */
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { notifyCatalog } from "../catalog/notify.js";
import type { Db } from "../db/client.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import { keyNotAllowed, refuseKey } from "../keys/use.js";
import { mapTakenDown, notPublic } from "../permissions/managed.js";
import { activeKeys, checkPublishable, checkWithdrawable } from "./access.js";
import { adminRequired } from "./errors.js";
import { lockFor } from "./locks.js";
import { getIn } from "./read.js";
import type { MapActor, MapDocument, MapRow, MapService, Tx } from "./types.js";

/**
 * Records which layers the map, public now, opens to everyone (D-170): an
 * admin's all of them; a non-admin's those that aren't public, which
 * `checkPublishable` has just found to be theirs to open. The others read
 * through the map only while they are public themselves.
 */
export async function openLayers(tx: Tx, mapId: string, by: MapActor | undefined): Promise<void> {
  const opened = await tx
    .select({ id: schema.layers.id })
    .from(schema.mapLayers)
    .innerJoin(schema.layers, eq(schema.layers.id, schema.mapLayers.layerId))
    .where(
      and(
        eq(schema.mapLayers.mapId, mapId),
        by && !by.isAdmin ? ne(schema.layers.visibility, "public") : undefined,
      ),
    )
    .orderBy(asc(schema.mapLayers.position));
  await tx
    .update(schema.maps)
    .set({ openedLayerIds: opened.map((l) => l.id) })
    .where(eq(schema.maps.id, mapId));
}

/**
 * With an API key, refuses a save that would open a layer to others (D-172). A
 * public layer is open already, but a map key would keep reading it once it is
 * private, so to a map with a key nothing is added.
 */
export async function refuseOpeningByKey(
  tx: Tx,
  map: MapRow,
  doc: MapDocument,
  added: readonly string[],
  by: MapActor | undefined,
): Promise<void> {
  if (!by?.key) return;
  if (doc.visibility !== undefined && doc.visibility !== map.visibility) {
    throw keyNotAllowed("An API key can't make a map public or private.");
  }
  if (doc.grantLayers) throw keyNotAllowed("An API key can't grant a team layers (grantLayers).");
  if (added.length === 0) return;
  const counts = await tx.execute<{ keys: number }>(
    sql`select ${activeKeys(sql`${map.id}::uuid`)} as keys`,
  );
  if ((counts.rows[0]?.keys ?? 0) > 0) {
    throw keyNotAllowed(
      "This map has a map key, which would read the layers you added. Adding them can't be done with an API key: sign in instead.",
    );
  }
  if (map.visibility !== "public") return;
  const [closed] = await tx
    .select({ id: schema.layers.id })
    .from(schema.layers)
    .where(
      and(
        inArray(
          schema.layers.id,
          added.filter((id) => !map.openedLayerIds.includes(id)),
        ),
        ne(schema.layers.visibility, "public"),
      ),
    )
    .limit(1);
  if (closed) {
    throw new ApiError(
      403,
      "key_not_allowed",
      "The map is public, and a layer you added is not. Opening it can't be done with an API key: sign in instead.",
      { layerId: closed.id },
    );
  }
}

/** The methods of the map service that decide whether everyone sees a map. */
export function createMapVisibility(db: Db): Pick<MapService, "setVisibility" | "setListed"> {
  return {
    async setVisibility(id, visibility, actor) {
      refuseKey(actor);
      return transact(db, async (tx) => {
        const opens = visibility === "public";
        const { row, by } = await lockFor(tx, id, actor, { layers: opens });
        await checkWithdrawable(tx, row, by);
        const isAdmin = !by || by.isAdmin;
        if (opens && !isAdmin) {
          if (row.takenDown) throw mapTakenDown();
          await checkPublishable(tx, id, by, { making: true });
        }
        const changed = visibility !== row.visibility;
        await tx
          .update(schema.maps)
          .set({
            visibility,
            updatedAt: new Date(),
            ...(opens ? {} : { openedLayerIds: [] }),
            // What an admin opens is listed at once; for the rest, one decides (D-208).
            ...(changed ? { listed: opens && isAdmin } : {}),
            // Someone else's map that an admin closes stays closed until an admin opens it.
            ...(opens
              ? { takenDown: false }
              : changed && isAdmin && row.ownerId !== null && row.ownerId !== by?.id
                ? { takenDown: true }
                : {}),
          })
          .where(eq(schema.maps.id, id));
        if (opens) await openLayers(tx, id, by);
        await notifyCatalog(tx, { entity: "map", id, action: "update" });
        return getIn(tx, id, by);
      });
    },

    async setListed(id, listed, actor) {
      refuseKey(actor);
      return transact(db, async (tx) => {
        const { row, by } = await lockFor(tx, id, actor);
        if (by && !by.isAdmin) throw adminRequired();
        if (row.visibility !== "public") throw notPublic("map");
        await tx.update(schema.maps).set({ listed }).where(eq(schema.maps.id, id));
        return getIn(tx, id, by);
      });
    },
  };
}
