/**
 * Which layers are made from other layers (D-253), and what follows from it for
 * everything else that changes a layer. What a recipe needs and does is in rights.ts,
 * run.ts and service.ts.
 *
 * A layer has its recipe from the start: the worker writes both in one transaction. It
 * can only lose it. So a change asks `refuseRecipe` under the layer's lock, and what it
 * finds there holds.
 */
import { and, asc, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import type { AuditService } from "../audit/service.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { DbOrTx } from "../jobs/service.js";

const r = schema.recipes;
const rs = schema.recipeSources;

/** Why a recipe no longer runs by itself. */
export type Stopped = NonNullable<(typeof r.$inferSelect)["stopped"]>;

export interface MadeLayer {
  id: string;
  slug: string;
  title: string;
}

/** Of these layers, those that are made from others. */
export async function withRecipe(tx: DbOrTx, layerIds: readonly string[]): Promise<Set<string>> {
  if (layerIds.length === 0) return new Set();
  const rows = await tx
    .select({ layerId: r.layerId })
    .from(r)
    .where(inArray(r.layerId, [...layerIds]));
  return new Set(rows.map((row) => row.layerId));
}

export const hasRecipe = async (tx: DbOrTx, layerId: string): Promise<boolean> =>
  (await withRecipe(tx, [layerId])).size > 0;

export const layerHasRecipe = () =>
  new ApiError(
    409,
    "layer_has_recipe",
    "This layer is made from other layers, so this change would be lost the next time. Change those layers or the recipe, or keep this layer as it is first.",
  );

/** 409 layer_has_recipe for a layer that is made from others. */
export async function refuseRecipe(tx: DbOrTx, layerId: string): Promise<void> {
  if (await hasRecipe(tx, layerId)) throw layerHasRecipe();
}

/**
 * Stops the recipes that use a layer which is getting a row rule, or is being deleted, and
 * gives the layers made from it. In the transaction of that change, which holds the
 * layer's row: a run holds its sources' rows FOR SHARE until its result is written, so it
 * either ends first or finds the change.
 */
export async function stopRecipesOf(
  tx: DbOrTx,
  sourceId: string,
  why: Exclude<Stopped, "no_access">,
  audit: Pick<AuditService, "record"> | undefined,
): Promise<MadeLayer[]> {
  const held = await tx
    .select({ layerId: r.layerId, stopped: r.stopped })
    .from(r)
    .where(
      inArray(
        r.layerId,
        tx.select({ id: rs.layerId }).from(rs).where(eq(rs.sourceLayerId, sourceId)),
      ),
    )
    .orderBy(asc(r.layerId))
    .for("update");
  if (held.length === 0) return [];
  const l = schema.layers;
  const named = await tx
    .select({ id: l.id, slug: l.slug, title: l.title })
    .from(l)
    .where(
      inArray(
        l.id,
        held.map((row) => row.layerId),
      ),
    );
  const before = new Map(held.map((row) => [row.layerId, row.stopped]));
  const made = named.map((layer) => ({ ...layer, stopped: before.get(layer.id) ?? null }));
  const running = made.filter((layer) => layer.stopped === null);
  // A source that is gone stays gone, whatever stopped the recipe before.
  const changed = why === "source_gone" ? made : running;
  if (changed.length > 0) {
    await tx
      .update(r)
      .set({ stopped: why, updatedAt: new Date() })
      .where(
        inArray(
          r.layerId,
          changed.map((layer) => layer.id),
        ),
      );
  }
  for (const layer of running) await recordStop(tx, audit, layer, why);
  return made
    .map(({ id, slug, title }) => ({ id, slug, title }))
    .sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
}

/** In the audit log as Karta's own doing: which source it was is in that change's entry. */
export async function recordStop(
  tx: DbOrTx,
  audit: Pick<AuditService, "record"> | undefined,
  layer: { id: string; title: string },
  why: Stopped,
): Promise<void> {
  await audit?.record(
    {
      actorId: null,
      actorLabel: "Recipe",
      action: "recipe.stop",
      entityType: "layer",
      entityId: layer.id,
      title: layer.title,
      method: "POST",
      route: "/api/layers/:id/recipe/run",
      status: 200,
      details: { reason: why },
    },
    tx,
  );
}

/** Stops one recipe that ran by itself and may no longer. Whether it did so just now. */
export async function stopRecipe(tx: DbOrTx, layerId: string, why: Stopped): Promise<boolean> {
  const stopped = await tx
    .update(r)
    .set({ stopped: why, updatedAt: new Date() })
    .where(and(eq(r.layerId, layerId), isNull(r.stopped)))
    .returning({ layerId: r.layerId });
  return stopped.length > 0;
}

export const hasRecipeSql = (layerId: SQL): SQL<boolean> =>
  sql<boolean>`exists (select 1 from ${r} mr where mr.layer_id = ${layerId})`;

/** Not a layer whose recipe has stopped: for the schedule's clock. */
export const notStoppedSql = (layerId: SQL): SQL =>
  sql`not exists (select 1 from ${r} sr where sr.layer_id = ${layerId} and sr.stopped is not null)`;
