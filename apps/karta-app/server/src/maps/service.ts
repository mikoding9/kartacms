/**
 * Maps (D-026, D-067 to D-069): an ordered list of layers, each with a style,
 * visibility and opacity, over a basemap, with an optional saved view.
 *
 * - The editor saves the whole map at once with `replace`, checked against
 *   the revision it started from: the map row is locked, so of two saves from
 *   the same revision exactly one wins and the other gets 409 map_changed.
 * - Every write bumps the revision and sends the catalog NOTIFY (entity
 *   `map`) in its transaction. Visibility is the exception: it is set on its
 *   own (D-071), outside the editor's draft, so it does not bump the revision.
 * - Deleting a layer, style or basemap needs nothing here: the foreign keys
 *   cascade or set null, and the catalog reloads on any NOTIFY.
 * - A non-admin actor (D-085) reads their own maps and public ones, and edits
 *   and deletes only their own private maps with no active map key (D-113),
 *   with layers one of their teams can read. Without an actor, or with an admin,
 *   every map.
 * - A publisher makes their own map public, or private again, when every layer
 *   on it is public or managed by a team of theirs that may make things public,
 *   and no row rule is bypassed (D-170). While that stays true, and only then,
 *   they also edit it while it is public; a save may not make it untrue. An
 *   owner may always make their map private or delete it, unless a map key or an
 *   admin's share holds it.
 * - A public map records the layers it opens, `opened_layer_ids` (D-170): an
 *   admin's all of them, a publisher's those they could make public. Any other
 *   layer on it reads as if the map were private.
 * - A map can be shared with teams (D-133, D-165), whose members then read it.
 *   An admin's share grants the layers the team has no permission on, recorded
 *   layer by layer (D-168), so like a map key it leaves the map to admins; an
 *   owner shares only with teams that read every layer.
 * - An API key, an admin's too, opens nothing (D-172): not visibility or shares,
 *   nor by a save. A save with one puts no layer on a map that map keys or a
 *   public map would open, and adds nothing to what the map opens or its shares
 *   grant, so that a layer made private later is closed there again.
 * - A map's layers can stand in groups, next to each other (D-174), and each can
 *   have a display filter (D-175). A filter opens and hides nothing: it is
 *   drawn by the client. One on a layer hidden from the owner is neither shown
 *   to them nor kept by their save, nor checked, which would tell of the layer.
 * - Map keys and owner edits are ordered by the map row: a save locks it
 *   `FOR UPDATE` and then counts the active keys; creating a map key locks it
 *   `FOR SHARE` in the insert's transaction. So a key is either committed
 *   before the save counts, which refuses it, or created after it commits.
 * - Locks are taken in one order: the person who asks, their teams, the map,
 *   its layers. A change that names its author needs the person's row anyway,
 *   and deleting a person updates their maps.
 *
 * Here are the changes of a map itself: making, saving, renaming, copying and deleting
 * it, and its picture. The rest is beside it: access.ts (who may), locks.ts, read.ts,
 * layers.ts (the layers of a save), visibility.ts, shares.ts, restore.ts, errors.ts
 * and types.ts.
 */
import { CLOSED, designForReader, fillClosed } from "@karta/job-types/map-data";
import { and, eq, like, ne, or, sql } from "drizzle-orm";
import { notifyCatalog } from "../catalog/notify.js";
import type { Db } from "../db/client.js";
import { pgError } from "../db/errors.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import { nextFreeSlug, slugify } from "../registry/layers.js";
import { checkEditable, checkPublishable, checkReadable, checkWithdrawable } from "./access.js";
import { checkGroups, groupsInUse } from "./arrange.js";
import { foreignKeyError, mapNotFound, slugTaken } from "./errors.js";
import { keepVersion } from "./keep-version.js";
import { checkBasemap, checkLayerList, checkLayers, withChecked, writeLayers } from "./layers.js";
import { lockActor, lockFor } from "./locks.js";
import { createMapReads, getIn } from "./read.js";
import { createMapRestore } from "./restore.js";
import { createMapShares, updateGrants } from "./shares.js";
import {
  MAX_MAP_TITLE,
  type MapActor,
  type MapJson,
  type MapLayerInput,
  type MapOptions,
  type MapService,
  type Tx,
  UUID,
  type WholeMap,
  type WholeMapSteps,
} from "./types.js";
import { createMapVisibility, openLayers, refuseOpeningByKey } from "./visibility.js";

export {
  canEditMap,
  canEditMapWithoutClosed,
  canMakeMapPublic,
  mapToWorkOn,
  mayWorkOn,
} from "./access.js";
export { versionNotFound, versionUnreadable } from "./errors.js";
export { checkLayerList } from "./layers.js";
export * from "./types.js";

/** "<title> (copy)", shortened so it stays within the title limit. */
export function copyTitle(title: string): string {
  const suffix = " (copy)";
  return `${title.slice(0, MAX_MAP_TITLE - suffix.length).trimEnd()}${suffix}`;
}

/** A free slug from the title: "parks", then "parks-2", … */
async function freeSlug(tx: Tx, title: string): Promise<string> {
  const base = slugify(title, "map");
  const taken = await tx
    .select({ slug: schema.maps.slug })
    .from(schema.maps)
    .where(or(eq(schema.maps.slug, base), like(schema.maps.slug, `${base}-%`)));
  return nextFreeSlug(
    base,
    taken.map((t) => t.slug),
  );
}

async function ensureSlugFree(tx: Tx, slug: string, except: string): Promise<void> {
  const [other] = await tx
    .select({ id: schema.maps.id })
    .from(schema.maps)
    .where(and(eq(schema.maps.slug, slug), ne(schema.maps.id, except)))
    .limit(1);
  if (other) throw slugTaken(slug);
}

export function createMapService(db: Db, options: MapOptions = {}): MapService {
  const { pubBaseUrl = "http://localhost/pub" } = options;

  /** Inserts a map with a free slug from its title, retrying if another insert takes it first. */
  async function insertMap(
    values: WholeMap,
    layers: readonly MapLayerInput[],
    actor?: MapActor,
    { before, after }: WholeMapSteps = {},
  ): Promise<MapJson> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await transact(db, async (tx) => {
          await before?.(tx);
          const by = await lockActor(tx, actor);
          // First, so a layer hidden from them answers as a missing one.
          await checkReadable(
            by,
            layers.map((l) => l.layerId),
          );
          await checkLayers(tx, layers);
          await checkBasemap(tx, values.basemapId ?? null);
          const slug = await freeSlug(tx, values.title);
          const [row] = await tx
            .insert(schema.maps)
            .values({ ...values, slug })
            .returning({ id: schema.maps.id });
          if (!row) throw new Error("Inserting the map returned no row.");
          await writeLayers(tx, row.id, layers);
          await keepVersion(tx, row.id, by?.id ?? null);
          await notifyCatalog(tx, { entity: "map", id: row.id, action: "insert" });
          const map = await getIn(tx, row.id, by);
          await after?.(tx, map);
          return map;
        });
      } catch (e) {
        const err = pgError(e);
        if (err?.code === "23505" && err.constraint === "maps_slug_key" && attempt < 5) continue;
        foreignKeyError(e);
      }
    }
  }

  return {
    ...createMapReads(db),
    ...createMapShares(db),
    ...createMapVisibility(db),
    ...createMapRestore(db, { ...options, pubBaseUrl }),

    async create(input, ownerId, actor) {
      const layers = (input.layerIds ?? []).map((layerId) => ({
        layerId,
        styleId: null,
        visible: true,
        opacity: 1,
      }));
      checkLayerList(layers.map((l) => l.layerId));
      // A non-admin's map is always private at first (D-085); so is everyone's.
      return insertMap(
        { title: input.title, description: input.description ?? null, ownerId },
        layers,
        actor,
      );
    },

    createWhole: (values, layers, steps) => insertMap(values, layers, undefined, steps),

    async replace(id, doc, actor) {
      checkLayerList(doc.layers.map((l) => l.layerId));
      if (doc.noBasemap && doc.basemapId !== null) {
        throw new ApiError(400, "invalid_body", "noBasemap and a basemapId cannot go together.");
      }
      checkGroups(doc.groups ?? [], doc.layers);
      try {
        return await transact(db, async (tx) => {
          const layerIds = doc.layers.map((l) => l.layerId);
          const { row: current, by } = await lockFor(tx, id, actor, {
            layers: true,
            adding: layerIds,
          });
          await checkWithdrawable(tx, current, by);
          // Of the layers it has now, one that the map doesn't open may be taken off:
          // if it stays, the check of the new layers below refuses it (D-170).
          if (current.visibility === "public" && by && !by.isAdmin) {
            await checkPublishable(tx, id, by, { opened: true });
          }
          if (current.revision !== doc.revision) {
            throw new ApiError(
              409,
              "map_changed",
              "Someone else saved this map since you opened it.",
            );
          }
          await ensureSlugFree(tx, doc.slug, id);
          await checkBasemap(tx, doc.basemapId);
          // Only the layers added: one already in the map stays, even if the teams lost it.
          const before = await tx
            .select({ layerId: schema.mapLayers.layerId })
            .from(schema.mapLayers)
            .where(eq(schema.mapLayers.mapId, id));
          const had = new Set(before.map((b) => b.layerId));
          const added = layerIds.filter((l) => !had.has(l));
          // First, so a layer hidden from them answers as a missing one.
          await checkReadable(by, added);
          await checkLayers(tx, doc.layers);
          const layers = await withChecked(tx, pubBaseUrl, id, doc.layers, by);
          await refuseOpeningByKey(tx, current, doc, added, by);
          await keepVersion(tx, id, null);
          await tx
            .update(schema.maps)
            .set({
              slug: doc.slug,
              title: doc.title,
              description: doc.description,
              ...(doc.keywords !== undefined ? { keywords: doc.keywords } : {}),
              basemapId: doc.basemapId,
              noBasemap: doc.noBasemap,
              view: doc.view,
              groups: groupsInUse(doc.groups ?? [], doc.layers),
              ...(doc.design !== undefined
                ? { design: doc.design && fillClosed(doc.design, current.design) }
                : {}),
              revision: sql`${schema.maps.revision} + 1`,
              updatedAt: new Date(),
            })
            .where(eq(schema.maps.id, id));
          await writeLayers(tx, id, layers);
          // A public map must not gain a layer its owner could not make public (D-170).
          if (current.visibility === "public") {
            if (by && !by.isAdmin) await checkPublishable(tx, id, by);
            if (by?.key) {
              // What it opens stays, but for the layers taken off (D-172).
              await tx
                .update(schema.maps)
                .set({ openedLayerIds: current.openedLayerIds.filter((l) => layerIds.includes(l)) })
                .where(eq(schema.maps.id, id));
            } else await openLayers(tx, id, by);
          }
          // With such a share only admins get here (`checkEditable`).
          await updateGrants(tx, id, layerIds, added, doc.grantLayers === true, by?.key);
          await keepVersion(tx, id, by?.id ?? null);
          await notifyCatalog(tx, { entity: "map", id, action: "update" });
          return getIn(tx, id, by);
        });
      } catch (e) {
        foreignKeyError(e);
      }
    },

    async update(id, changes, actor) {
      try {
        return await transact(db, async (tx) => {
          const { row, by } = await lockFor(tx, id, actor);
          await checkEditable(tx, row, by);
          if (changes.slug !== undefined) await ensureSlugFree(tx, changes.slug, id);
          // Keywords are catalogue metadata, not the editor's draft: alone, no new revision.
          const draft =
            changes.title !== undefined ||
            changes.description !== undefined ||
            changes.slug !== undefined;
          await keepVersion(tx, id, null);
          await tx
            .update(schema.maps)
            .set({
              ...(changes.title !== undefined ? { title: changes.title } : {}),
              ...(changes.description !== undefined ? { description: changes.description } : {}),
              ...(changes.slug !== undefined ? { slug: changes.slug } : {}),
              ...(changes.keywords !== undefined ? { keywords: changes.keywords } : {}),
              ...(draft ? { revision: sql`${schema.maps.revision} + 1` } : {}),
              updatedAt: new Date(),
            })
            .where(eq(schema.maps.id, id));
          await keepVersion(tx, id, by?.id ?? null);
          await notifyCatalog(tx, { entity: "map", id, action: "update" });
          return getIn(tx, id, by);
        });
      } catch (e) {
        foreignKeyError(e);
      }
    },

    async duplicate(id, title, ownerId, actor) {
      const source = await getIn(db, id, actor);
      // An owner is still told of a layer they can't read, without its title; the copy leaves it out.
      const layers = source.layers.filter(({ layer }) => layer.title !== null);
      const closed = new Set(
        source.layers.flatMap((l) => (l.layer.title === null ? l.layerId : [])),
      );
      return insertMap(
        {
          title: title ?? copyTitle(source.title),
          description: source.description,
          keywords: source.keywords,
          basemapId: source.basemapId,
          noBasemap: source.noBasemap,
          view: source.view,
          groups: groupsInUse(source.groups, layers),
          design:
            source.design &&
            designForReader(source.design, (id) => id !== CLOSED && !closed.has(id)),
          ownerId,
        },
        // A filter that no longer works is copied too: the copy looks the same.
        layers.map(({ layer, styleName, closed, filterProblem, ...own }) => own),
        actor,
      );
    },

    async remove(id, actor, { within } = {}) {
      if (!UUID.test(id)) throw mapNotFound(id);
      const thumbnailId = await transact(db, async (tx) => {
        const { row, by } = await lockFor(tx, id, actor);
        await checkWithdrawable(tx, row, by);
        await within?.(tx, row);
        await tx.delete(schema.maps).where(eq(schema.maps.id, id));
        await notifyCatalog(tx, { entity: "map", id, action: "delete" });
        return row.thumbnailId;
      });
      await options.dropThumbnail?.(thumbnailId);
    },

    async checkEditable(id, actor) {
      await transact(db, async (tx) => {
        const { row, by } = await lockFor(tx, id, actor);
        await checkEditable(tx, row, by);
      });
    },

    async setThumbnail(id, thumbnail, actor) {
      return transact(db, async (tx) => {
        const { row, by } = await lockFor(tx, id, actor);
        await checkEditable(tx, row, by);
        if (!thumbnail.chosen && !thumbnail.replace && row.thumbnailChosen && row.thumbnailId) {
          return { kept: row.thumbnailId };
        }
        await tx
          .update(schema.maps)
          .set({
            thumbnailId: thumbnail.id,
            thumbnailType: thumbnail.type,
            thumbnailChosen: thumbnail.chosen,
          })
          .where(eq(schema.maps.id, id));
        return { before: row.thumbnailId };
      });
    },

    async clearThumbnail(id, actor) {
      return transact(db, async (tx) => {
        const { row, by } = await lockFor(tx, id, actor);
        await checkEditable(tx, row, by);
        await tx
          .update(schema.maps)
          .set({ thumbnailId: null, thumbnailType: null, thumbnailChosen: false })
          .where(eq(schema.maps.id, id));
        return row.thumbnailId;
      });
    },
  };
}
