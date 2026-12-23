/**
 * Who manages a layer (D-169): an admin, or a publisher in a team with
 * `manage` on it. `/api`'s guard asks before a route runs; every service that
 * changes a layer asks again with `assertManages`, inside its transaction, so
 * a role, a membership or a permission taken away in between still counts.
 */
import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { CurrentUser } from "../auth/guard.js";
import { can } from "../auth/roles.js";
import { type CachedLayer, type CatalogSnapshot, permissionsByTeam } from "../catalog/cache.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { DbOrTx } from "../jobs/service.js";
import { keyNotAllowed, type RequestKey } from "../keys/use.js";
import { teamsAccess } from "../tiles/access.js";

/** Who changes a layer, and with which key. Only these are trusted: the rest is read again. */
export type Manager = Pick<CurrentUser, "id" | "key">;

/** A team through which someone manages a layer. */
export interface ManagingTeam {
  id: string;
  name: string;
  /** Its publishers may make the layer public, and private again (D-170). */
  canMakePublic: boolean;
}

/** What `assertManages` found: the locked layer, and by which right. */
export interface Management {
  layer: typeof schema.layers.$inferSelect;
  isAdmin: boolean;
  /** The person's own teams that manage the layer, by name; empty for an admin. */
  teams: ManagingTeam[];
  /** The API key they act through (D-172), which narrows what `isAdmin` allows. */
  key?: RequestKey | undefined;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const layerNotFound = (id: string) =>
  new ApiError(404, "layer_not_found", `No layer with id ${id}.`);

export const manageRequired = () =>
  new ApiError(403, "manage_required", "None of your teams manages this layer.");

export const rowRuleAdminOnly = () =>
  new ApiError(
    403,
    "row_rule_admin_only",
    "A team has a row rule on this layer, and this would remove it. Only an admin can do that.",
  );

/** Said to an admin's key, for whom a session would do (D-172). */
export const rowRuleNotByKey = () =>
  keyNotAllowed(
    "A team has a row rule on this layer, and this would remove it. That can't be done with an API key: sign in instead.",
  );

export const makePublicRequired = () =>
  new ApiError(
    403,
    "make_public_required",
    "None of your teams that manage this layer may make it public or private.",
  );

/** The teams, of those given, that manage the layer whoever is in them: whole-layer read and `manage`. */
export function managingTeams(
  teamIds: Iterable<string>,
  layer: Pick<CachedLayer, "id" | "mode">,
  snapshot: Pick<CatalogSnapshot, "permissionsByTeam">,
): string[] {
  return [...teamIds].filter((id) => teamsAccess([id], layer, snapshot, "manage").read);
}

/** Whether the person manages the layer, by a snapshot of the permissions: for lists and answers. */
export function managesLayer(
  user: Pick<CurrentUser, "role" | "isAdmin" | "teams">,
  layer: Pick<CachedLayer, "id" | "mode">,
  snapshot: Pick<CatalogSnapshot, "permissionsByTeam">,
): boolean {
  if (user.isAdmin) return true;
  if (!can(user, "manage_layers")) return false;
  return teamsAccess(
    user.teams.map((t) => t.id),
    layer,
    snapshot,
    "manage",
  ).read;
}

/** The person as they are now, held until the transaction ends. */
async function lockedPerson(tx: DbOrTx, id: string) {
  const [person] = UUID.test(id)
    ? await tx
        .select({ role: schema.users.role, status: schema.users.status })
        .from(schema.users)
        .where(eq(schema.users.id, id))
        .for("share")
    : [];
  return person?.status === "active" ? person : undefined;
}

/** Whether the person is an active admin now; held like `assertManages`. */
export async function isAdminNow(tx: DbOrTx, user: Manager): Promise<boolean> {
  const person = await lockedPerson(tx, user.id);
  return person !== undefined && can(person, "administer");
}

/**
 * Refuses unless the person manages the layer now. Call it in the change's
 * transaction, before anything else of the layer is read or locked.
 *
 * It locks the layer's row (permissions change only under that lock), then the
 * person's (their role and teams change only under that one), then their
 * teams' (a team's deletion and its "Can make public" take it), and reads
 * after each. So whatever takes the right away either waits for this
 * transaction or is seen here.
 *
 * 404 layer_not_found when they can't read the layer either, else 403
 * manage_required.
 */
export async function assertManages(
  tx: DbOrTx,
  user: Manager,
  layerId: string,
): Promise<Management> {
  const [layer] = UUID.test(layerId)
    ? await tx.select().from(schema.layers).where(eq(schema.layers.id, layerId)).for("update")
    : [];
  if (!layer) throw layerNotFound(layerId);
  const person = await lockedPerson(tx, user.id);
  if (!person) throw layerNotFound(layerId);
  const { key } = user;
  if (can(person, "administer")) return { layer, isAdmin: true, teams: [], key };

  const mine = await tx
    .select({
      id: schema.teams.id,
      name: schema.teams.name,
      canMakePublic: schema.teams.canMakePublic,
    })
    .from(schema.teams)
    .where(
      inArray(
        schema.teams.id,
        tx
          .select({ id: schema.teamMembers.teamId })
          .from(schema.teamMembers)
          .where(eq(schema.teamMembers.userId, user.id)),
      ),
    )
    .orderBy(asc(schema.teams.id))
    .for("key share");
  const teamIds = mine.map((t) => t.id);
  const snapshot = await layerPermissions(tx, layer, teamIds);
  const managing = can(person, "manage_layers")
    ? new Set(managingTeams(teamIds, layer, snapshot))
    : new Set<string>();
  if (managing.size === 0) {
    const reads =
      layer.visibility === "public" || teamsAccess(teamIds, layer, snapshot, "read").read;
    throw reads ? manageRequired() : layerNotFound(layerId);
  }
  const teams = mine.filter((t) => managing.has(t.id)).sort((a, b) => a.name.localeCompare(b.name));
  return { layer, isAdmin: false, teams, key };
}

/**
 * Locks a layer for a change by `actor`, who must manage it (`assertManages`).
 * Null: the server itself, not a person, with every right.
 */
export async function lockForChange(
  tx: DbOrTx,
  actor: Manager | null,
  layerId: string,
): Promise<Management> {
  if (actor) return assertManages(tx, actor, layerId);
  const [layer] = UUID.test(layerId)
    ? await tx.select().from(schema.layers).where(eq(schema.layers.id, layerId)).for("update")
    : [];
  if (!layer) throw layerNotFound(layerId);
  return { layer, isAdmin: true, teams: [] };
}

/** These teams' permissions on one layer, shaped as the catalog's. */
async function layerPermissions(
  tx: DbOrTx,
  layer: typeof schema.layers.$inferSelect,
  teamIds: readonly string[],
): Promise<Pick<CatalogSnapshot, "permissionsByTeam">> {
  const rows =
    teamIds.length === 0
      ? []
      : await tx
          .select({
            id: schema.permissions.id,
            teamId: schema.permissions.teamId,
            layerId: schema.permissions.layerId,
            rowFilter: schema.permissions.rowFilter,
            action: schema.permissions.action,
          })
          .from(schema.permissions)
          .where(
            and(
              eq(schema.permissions.layerId, layer.id),
              inArray(schema.permissions.teamId, [...teamIds]),
            ),
          );
  return { permissionsByTeam: permissionsByTeam(rows, new Map([[layer.id, layer]]), () => {}) };
}

/**
 * Refuses a change by someone who isn't an admin, or by any API key (D-172),
 * when a team has a row rule on the layer (rule 12, D-169). For changes that would remove or bypass one,
 * whatever the request says; the answer names no team. Call it after
 * `assertManages`, whose lock keeps new rules out.
 */
export async function refuseRuleRemoval(
  tx: DbOrTx,
  { layer, isAdmin, key }: Pick<Management, "layer" | "isAdmin" | "key">,
): Promise<void> {
  if (isAdmin && !key) return;
  const [rule] = await tx
    .select({ found: sql`1` })
    .from(schema.permissions)
    .where(and(eq(schema.permissions.layerId, layer.id), isNotNull(schema.permissions.rowFilter)))
    .limit(1);
  if (rule) throw isAdmin ? rowRuleNotByKey() : rowRuleAdminOnly();
}
