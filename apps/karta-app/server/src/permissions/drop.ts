/**
 * Removing row rules fails closed (D-055, D-086). Switching a layer with row
 * rules to cached, publishing it, or making it public removes the rules in
 * the same transaction as the change, and only when the request says so.
 */
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { notifyCatalog } from "../catalog/notify.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { DbOrTx } from "../jobs/service.js";
import { type MaybeKeyed, refuseKey } from "../keys/use.js";

/** What a request says about the layer's row rules (D-086). */
export interface RowRuleDrop {
  /** The rules may be removed. Harmless when there are none. */
  dropRowRules?: boolean | undefined;
  /** Of the teams with a rule, those that get whole-layer read instead. */
  wholeLayerRead?: readonly string[] | undefined;
}

/** An API key never asks to drop row rules, nor to give a team the whole layer (D-172). */
export function refuseDropByKey(actor: MaybeKeyed | null, drop: RowRuleDrop): void {
  if (drop.dropRowRules || (drop.wholeLayerRead?.length ?? 0) > 0) {
    refuseKey(actor, "An API key can't remove row rules or give a team the whole layer.");
  }
}

/**
 * Removes the layer's row rules for a change that cannot keep them. Call it
 * in the change's transaction, after the layer row is locked (`for update`),
 * so no rule can be added in between (the permission PUT locks it too).
 *
 * - `cached` (a switch to cached, or publish): the teams in `wholeLayerRead`
 *   keep a permission without a rule; the others lose theirs. Each must be
 *   one of the teams with a rule (400 invalid_body).
 * - `public`: a public layer is read whole by everyone (D-083), so every
 *   rule-bearing permission is deleted and `wholeLayerRead` is ignored.
 *
 * Only an admin removes a row rule (D-169): for anyone else call
 * `refuseRuleRemoval` first.
 *
 * A team that loses its read permission loses its export, write and manage
 * permissions too (D-099, D-125, D-169); one that keeps whole-layer read keeps them.
 *
 * Without `dropRowRules: true` it refuses with 409 row_rules_present and the
 * teams concerned. Returns whether anything changed.
 */
export async function dropRowRules(
  tx: DbOrTx,
  layerId: string,
  change: "cached" | "public",
  drop: RowRuleDrop,
): Promise<boolean> {
  const ruled = await tx
    .select({ id: schema.permissions.id, teamId: schema.teams.id, teamName: schema.teams.name })
    .from(schema.permissions)
    .innerJoin(schema.teams, eq(schema.teams.id, schema.permissions.teamId))
    .where(
      and(
        eq(schema.permissions.layerId, layerId),
        eq(schema.permissions.action, "read"),
        isNotNull(schema.permissions.rowFilter),
      ),
    )
    .orderBy(schema.teams.name);
  if (ruled.length === 0) return false;
  if (drop.dropRowRules !== true) {
    throw new ApiError(
      409,
      "row_rules_present",
      change === "public"
        ? "A public layer is read whole by everyone: making it public removes its row rules."
        : "Cached and published layers have no row rules: the change removes them, and the teams lose access unless given whole-layer read.",
      { teams: ruled.map((r) => ({ id: r.teamId, name: r.teamName })) },
    );
  }
  const keep = new Set(change === "public" ? [] : (drop.wholeLayerRead ?? []));
  const affected = new Set(ruled.map((r) => r.teamId));
  const stray = [...keep].filter((id) => !affected.has(id));
  if (stray.length > 0) {
    throw new ApiError(
      400,
      "invalid_body",
      "wholeLayerRead may name only teams that have a row rule on this layer.",
      { teamIds: stray },
    );
  }
  const widened = ruled.filter((r) => keep.has(r.teamId)).map((r) => r.id);
  const removed = ruled.filter((r) => !keep.has(r.teamId)).map((r) => r.id);
  if (widened.length > 0) {
    await tx
      .update(schema.permissions)
      .set({ rowFilter: sql`null` })
      .where(inArray(schema.permissions.id, widened));
  }
  if (removed.length > 0) {
    await tx.delete(schema.permissions).where(inArray(schema.permissions.id, removed));
    // The others need read (D-099, D-125, D-169): a team that loses read loses them.
    const teams = ruled.filter((r) => !keep.has(r.teamId)).map((r) => r.teamId);
    await tx
      .delete(schema.permissions)
      .where(
        and(
          eq(schema.permissions.layerId, layerId),
          inArray(schema.permissions.action, ["export", "write", "manage"]),
          inArray(schema.permissions.teamId, teams),
        ),
      );
  }
  await notifyCatalog(tx, { entity: "permission", id: layerId, action: "update" });
  return true;
}
