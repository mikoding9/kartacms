/**
 * Sharing a map with teams (D-133, D-165), and the layers an admin's share grants
 * (D-168).
 */
import { and, asc, eq, inArray, isNotNull, ne, or, type SQL, sql } from "drizzle-orm";
import { notifyCatalog } from "../catalog/notify.js";
import type { Db } from "../db/client.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError, notThere } from "../errors.js";
import { keyNotAllowed, type RequestKey, refuseKey } from "../keys/use.js";
import { checkEditable, readsWithoutOwning } from "./access.js";
import { adminRequired, mapNotFound } from "./errors.js";
import { lockFor } from "./locks.js";
import { getIn, namedLayers } from "./read.js";
import { type MapActor, type MapService, type Tx, UUID } from "./types.js";

/** Other people's personal teams bear their names (D-195), so only admins see those. */
function visibleTeams(actor: MapActor | undefined): SQL | undefined {
  if (!actor || actor.isAdmin) return undefined;
  return or(
    eq(schema.teams.personal, false),
    sql`exists (select 1 from ${schema.teamMembers} m
      where m.team_id = ${schema.teams.id} and m.user_id = ${actor.id})`,
    // The map is shared with it already: its owner can see and end that.
    isNotNull(schema.mapTeams.mapId),
  );
}

async function maySeeTeam(tx: Tx, teamId: string, actor: MapActor | undefined): Promise<boolean> {
  if (!actor || actor.isAdmin) return true;
  const [team] = await tx
    .select({ personal: schema.teams.personal })
    .from(schema.teams)
    .where(eq(schema.teams.id, teamId));
  if (!team?.personal) return team !== undefined;
  const [member] = await tx
    .select({ id: schema.teamMembers.userId })
    .from(schema.teamMembers)
    .where(and(eq(schema.teamMembers.teamId, teamId), eq(schema.teamMembers.userId, actor.id)));
  return member !== undefined;
}

/**
 * Locks teams against a permission given to them at the same moment
 * (`put` in permissions/service.ts takes the same lock), so a layer is never
 * both granted by a share and given a permission (D-168). In id order, and
 * after the map's layers are written, since `put` locks its layer first.
 */
async function lockTeams(tx: Tx, teamIds: readonly string[]) {
  if (teamIds.length === 0) return [];
  return tx
    .select({ id: schema.teams.id })
    .from(schema.teams)
    .where(inArray(schema.teams.id, [...teamIds]))
    .orderBy(asc(schema.teams.id))
    .for("no key update");
}

/** Of these layers, for each team, those it has a permission on, fitting or not. */
async function permittedLayers(
  tx: Tx,
  teamIds: readonly string[],
  layerIds: readonly string[],
): Promise<Map<string, Set<string>>> {
  const byTeam = new Map<string, Set<string>>(teamIds.map((id) => [id, new Set()]));
  if (teamIds.length === 0 || layerIds.length === 0) return byTeam;
  const rows = await tx
    .select({ teamId: schema.permissions.teamId, layerId: schema.permissions.layerId })
    .from(schema.permissions)
    .where(
      and(
        eq(schema.permissions.action, "read"),
        inArray(schema.permissions.teamId, [...teamIds]),
        inArray(schema.permissions.layerId, [...layerIds]),
      ),
    );
  for (const p of rows) byTeam.get(p.teamId)?.add(p.layerId);
  return byTeam;
}

/**
 * After an admin's save: what each admin's share grants follows the layers
 * (D-168). An added layer is granted to a team with no permission on it; one
 * that left the map leaves the grants; the others stay as they were. New
 * grants of layers that aren't public need `confirmed`: 409 share_grants_layers
 * otherwise. A key grants nothing new (D-172): 403 in place of the 409.
 */
export async function updateGrants(
  tx: Tx,
  mapId: string,
  layerIds: readonly string[],
  added: readonly string[],
  confirmed: boolean,
  key: RequestKey | undefined,
) {
  const ofMap = and(eq(schema.mapTeams.mapId, mapId), eq(schema.mapTeams.grants, true));
  const shares = await tx
    .select({ teamId: schema.mapTeams.teamId })
    .from(schema.mapTeams)
    .where(ofMap);
  const teamIds = (
    await lockTeams(
      tx,
      shares.map((s) => s.teamId),
    )
  ).map((t) => t.id);
  if (teamIds.length === 0) return;
  // Read again: a permission given while waiting for the lock took its layer out.
  const current = await tx
    .select({ teamId: schema.mapTeams.teamId, granted: schema.mapTeams.grantedLayerIds })
    .from(schema.mapTeams)
    .where(ofMap);
  const permitted = await permittedLayers(tx, teamIds, added);
  if (!confirmed && added.length > 0) {
    const layers = await tx
      .select({ id: schema.layers.id, title: schema.layers.title })
      .from(schema.layers)
      .where(and(inArray(schema.layers.id, [...added]), ne(schema.layers.visibility, "public")));
    const inOrder = layers.sort((a, b) => layerIds.indexOf(a.id) - layerIds.indexOf(b.id));
    const names = await tx
      .select({ id: schema.teams.id, name: schema.teams.name })
      .from(schema.teams)
      .where(inArray(schema.teams.id, teamIds))
      .orderBy(asc(schema.teams.name), asc(schema.teams.id));
    const teams = names
      .map((t) => ({ ...t, layers: inOrder.filter((l) => !permitted.get(t.id)?.has(l.id)) }))
      .filter((t) => t.layers.length > 0);
    if (teams.length > 0 && key) {
      throw keyNotAllowed(
        "The map is shared with a team that has no permission on a layer you added. Granting it can't be done with an API key: sign in instead.",
      );
    }
    if (teams.length > 0) {
      throw new ApiError(
        409,
        "share_grants_layers",
        `The map is shared with ${teams.length === 1 ? "a team" : `${teams.length} teams`} with no permission on a layer you added; saving lets ${teams.length === 1 ? "it" : "them"} read that layer whole through the map. Send grantLayers: true to go ahead.`,
        { teams },
      );
    }
  }
  for (const { teamId, granted } of current) {
    const keep = new Set(granted);
    for (const id of key ? [] : added) {
      if (permitted.get(teamId)?.has(id) === false) keep.add(id);
    }
    await tx
      .update(schema.mapTeams)
      .set({ grantedLayerIds: layerIds.filter((id) => keep.has(id)) })
      .where(and(eq(schema.mapTeams.mapId, mapId), eq(schema.mapTeams.teamId, teamId)));
  }
}

/** The methods of the map service about its teams. */
export function createMapShares(
  db: Db,
): Pick<MapService, "shareWithTeam" | "teamChoices" | "unshareTeam"> {
  return {
    async shareWithTeam(id, teamId, options, teamUnreadable, actor) {
      refuseKey(actor);
      return transact(db, async (tx) => {
        const { row, by } = await lockFor(tx, id, actor);
        await checkEditable(tx, row, by);
        // Locked, so the team can't be deleted, nor given a permission, before the share is stored.
        const [team] = UUID.test(teamId) ? await lockTeams(tx, [teamId]) : [];
        if (!team || !(await maySeeTeam(tx, team.id, by))) {
          throw notThere("team", teamId);
        }
        const layers = await namedLayers(tx, id, by);
        const unreadable = new Set(
          await teamUnreadable(
            teamId,
            layers.map((l) => l.id),
          ),
        );
        const ungranted = layers
          .filter((l) => unreadable.has(l.id))
          .map(({ id, title }) => ({ id, title }));
        const grants = !by || by.isAdmin;
        if (ungranted.length > 0 && !grants) {
          throw new ApiError(
            409,
            "team_cannot_read",
            `The team can't read ${ungranted.length === 1 ? "a layer" : `${ungranted.length} layers`} on this map. Only an admin can share it with that team.`,
            { layers: ungranted },
          );
        }
        if (ungranted.length > 0 && !options.grantLayers) {
          throw new ApiError(
            409,
            "share_grants_layers",
            `The team can't read ${ungranted.length === 1 ? "a layer" : `${ungranted.length} layers`} on this map; sharing lets it read ${ungranted.length === 1 ? "that layer" : "them"} whole through the map. Send grantLayers: true to go ahead.`,
            { layers: ungranted },
          );
        }
        // The layers the team has no permission on: those confirmed above, and
        // public ones, which it keeps on this map if they become private.
        const permitted = (
          await permittedLayers(
            tx,
            [team.id],
            layers.map((l) => l.id),
          )
        ).get(team.id);
        const grantedLayerIds = grants
          ? layers
              .filter((l) => !permitted?.has(l.id))
              .filter((l) => unreadable.has(l.id) || l.visibility === "public")
              .map((l) => l.id)
          : [];
        await tx
          .insert(schema.mapTeams)
          .values({ mapId: id, teamId, grants, grantedLayerIds, createdBy: options.userId ?? null })
          .onConflictDoUpdate({
            target: [schema.mapTeams.mapId, schema.mapTeams.teamId],
            set: {
              grants,
              grantedLayerIds,
              createdBy: options.userId ?? null,
              createdAt: new Date(),
            },
          });
        await notifyCatalog(tx, { entity: "map", id, action: "update" });
        return getIn(tx, id, by);
      });
    },

    async teamChoices(id, teamUnreadable, actor) {
      if (!UUID.test(id)) throw mapNotFound(id);
      const [row] = await db.select().from(schema.maps).where(eq(schema.maps.id, id));
      if (!row) throw mapNotFound(id);
      if (actor && !actor.isAdmin && row.ownerId !== actor.id) {
        const readable = await db.transaction((tx) => readsWithoutOwning(tx, row, actor));
        throw readable ? adminRequired() : mapNotFound(id);
      }
      const layers = (await namedLayers(db, id, actor)).map(({ id, title }) => ({ id, title }));
      const teams = await db
        .select({
          id: schema.teams.id,
          name: schema.teams.name,
          grants: schema.mapTeams.grants,
          grantedLayerIds: schema.mapTeams.grantedLayerIds,
        })
        .from(schema.teams)
        .leftJoin(
          schema.mapTeams,
          and(eq(schema.mapTeams.teamId, schema.teams.id), eq(schema.mapTeams.mapId, id)),
        )
        .where(visibleTeams(actor))
        .orderBy(asc(schema.teams.name), asc(schema.teams.id));
      const ids = layers.map((l) => l.id);
      return Promise.all(
        teams.map(async (r) => {
          const unreadable = new Set(await teamUnreadable(r.id, ids));
          const granted = new Set(r.grants ? r.grantedLayerIds : []);
          return {
            id: r.id,
            name: r.name,
            shared: r.grants === null ? null : { grants: r.grants },
            unreadable: layers.filter((l) => unreadable.has(l.id) && !granted.has(l.id)),
            granted: layers.filter((l) => granted.has(l.id)),
          };
        }),
      );
    },

    async unshareTeam(id, teamId, actor) {
      return transact(db, async (tx) => {
        const { row, by } = await lockFor(tx, id, actor);
        if (by && !by.isAdmin && row.ownerId !== by.id) {
          throw (await readsWithoutOwning(tx, row, by)) ? adminRequired() : mapNotFound(id);
        }
        if (UUID.test(teamId)) {
          await tx
            .delete(schema.mapTeams)
            .where(and(eq(schema.mapTeams.mapId, id), eq(schema.mapTeams.teamId, teamId)));
        }
        await notifyCatalog(tx, { entity: "map", id, action: "update" });
        return getIn(tx, id, by);
      });
    },
  };
}
