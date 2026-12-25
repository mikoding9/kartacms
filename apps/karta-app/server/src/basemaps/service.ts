/**
 * Basemaps (D-046, D-070): admins add, edit and delete them and choose the
 * default. Each write sends the catalog NOTIFY in its transaction. Writes are
 * serialised by a transaction-level advisory lock, so there is always exactly
 * one default once a basemap exists (D-031).
 *
 * The basemap style cache needs no invalidation: it is keyed by URL, so a
 * changed URL is fetched afresh, and a changed document at the same URL is
 * picked up within the cache's TTL.
 */
import { asc, count, desc, eq, getTableColumns, sql } from "drizzle-orm";
import { notifyCatalog } from "../catalog/notify.js";
import type { Db } from "../db/client.js";
import { pgError } from "../db/errors.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import {
  type BasemapCheckResult,
  type BasemapFetchers,
  type BasemapType,
  checkBasemap,
} from "./check.js";

type BasemapRow = typeof schema.basemaps.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** A basemap as the API returns it: the row, how many maps chose it and its picture. */
export type BasemapJson = Omit<BasemapRow, "thumbnailId" | "thumbnailType"> & {
  usedBy: number;
  /** `/api/basemaps/<id>/thumbnail?v=<thumbnail id>`; null for none. */
  thumbnailUrl: string | null;
};

export const basemapThumbnailUrl = (id: string, thumbnailId: string | null): string | null =>
  thumbnailId ? `/api/basemaps/${id}/thumbnail?v=${thumbnailId}` : null;

function toJson(row: BasemapRow & { usedBy: number }): BasemapJson {
  const { thumbnailId, thumbnailType: _, ...rest } = row;
  return { ...rest, thumbnailUrl: basemapThumbnailUrl(row.id, thumbnailId) };
}

export interface NewBasemap {
  name: string;
  type: BasemapType;
  url: string;
  attribution?: string | null | undefined;
}

export interface BasemapChanges {
  name?: string | undefined;
  type?: BasemapType | undefined;
  url?: string | undefined;
  attribution?: string | null | undefined;
}

export interface BasemapService {
  /** The default first, then by name. */
  list(): Promise<BasemapJson[]>;
  create(input: NewBasemap): Promise<BasemapJson>;
  update(id: string, changes: BasemapChanges): Promise<BasemapJson>;
  remove(id: string): Promise<void>;
  setDefault(id: string): Promise<BasemapJson>;
  check(type: BasemapType, url: string): Promise<BasemapCheckResult>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Key of the advisory lock that serialises basemap writes. */
const LOCK = sql`select pg_advisory_xact_lock(hashtext('karta.basemaps'))`;

const notFound = (id: string) =>
  new ApiError(404, "basemap_not_found", `No basemap with id ${id}.`);

export function createBasemapService(
  db: Db,
  fetchers: BasemapFetchers,
  options: {
    /** Deletes a picture nothing points at any more. */
    dropThumbnail?: ((id: string | null) => Promise<void>) | undefined;
  } = {},
): BasemapService {
  // Written out: inside the subquery an unqualified "id" would be the map's.
  const usedBy = sql<number>`(
    select count(*)::int from karta.maps m where m.basemap_id = "basemaps"."id"
  )`.mapWith(Number);

  async function getJson(tx: Db | Tx, id: string): Promise<BasemapJson> {
    if (!UUID.test(id)) throw notFound(id);
    const [row] = await tx
      .select({ ...getTableColumns(schema.basemaps), usedBy })
      .from(schema.basemaps)
      .where(eq(schema.basemaps.id, id));
    if (!row) throw notFound(id);
    return toJson(row);
  }

  async function mustPass(type: BasemapType, url: string): Promise<void> {
    const result = await checkBasemap(fetchers, type, url);
    if (!result.ok) throw new ApiError(422, result.error, result.message);
  }

  /** The unique name index → 409; anything else is rethrown. */
  function nameTaken(e: unknown, name: string | undefined): never {
    const err = pgError(e);
    if (err?.code === "23505" && err.constraint === "basemaps_name_key") {
      throw new ApiError(
        409,
        "basemap_name_taken",
        `A basemap named "${name ?? ""}" already exists.`,
      );
    }
    throw e;
  }

  return {
    async list() {
      const rows = await db
        .select({ ...getTableColumns(schema.basemaps), usedBy })
        .from(schema.basemaps)
        .orderBy(desc(schema.basemaps.isDefault), asc(schema.basemaps.name));
      return rows.map(toJson);
    },

    async create(input) {
      await mustPass(input.type, input.url);
      try {
        return await db.transaction(async (tx) => {
          await tx.execute(LOCK);
          // The first basemap is the default: there is always one (D-031).
          const [existing] = await tx.select({ n: count() }).from(schema.basemaps);
          const [row] = await tx
            .insert(schema.basemaps)
            .values({
              name: input.name,
              type: input.type,
              url: input.url,
              attribution: input.attribution ?? null,
              isDefault: (existing?.n ?? 0) === 0,
            })
            .returning();
          if (!row) throw new Error("Inserting the basemap returned no row.");
          await notifyCatalog(tx, { entity: "basemap", id: row.id, action: "insert" });
          return toJson({ ...row, usedBy: 0 });
        });
      } catch (e) {
        nameTaken(e, input.name);
      }
    },

    async update(id, changes) {
      const current = await getJson(db, id);
      const type = changes.type ?? current.type;
      const url = changes.url ?? current.url;
      if (type !== current.type || url !== current.url) await mustPass(type, url);
      try {
        const { basemap, dropped } = await db.transaction(async (tx) => {
          await tx.execute(LOCK);
          const [before] = await tx
            .select()
            .from(schema.basemaps)
            .where(eq(schema.basemaps.id, id))
            .for("update");
          if (!before) throw notFound(id);
          // The picture shows what was at the old address.
          const outdated = type !== before.type || url !== before.url;
          await tx
            .update(schema.basemaps)
            .set({
              ...(changes.name !== undefined ? { name: changes.name } : {}),
              ...(changes.attribution !== undefined ? { attribution: changes.attribution } : {}),
              type,
              url,
              ...(outdated ? { thumbnailId: null, thumbnailType: null } : {}),
              updatedAt: new Date(),
            })
            .where(eq(schema.basemaps.id, id));
          await notifyCatalog(tx, { entity: "basemap", id, action: "update" });
          return {
            basemap: await getJson(tx, id),
            dropped: outdated ? before.thumbnailId : null,
          };
        });
        await options.dropThumbnail?.(dropped);
        return basemap;
      } catch (e) {
        nameTaken(e, changes.name);
      }
    },

    async remove(id) {
      if (!UUID.test(id)) throw notFound(id);
      // Maps that show it are locked after it; a map being saved locks them the other way round.
      const dropped = await transact(db, async (tx) => {
        await tx.execute(LOCK);
        const [row] = await tx
          .select({
            isDefault: schema.basemaps.isDefault,
            thumbnailId: schema.basemaps.thumbnailId,
          })
          .from(schema.basemaps)
          .where(eq(schema.basemaps.id, id))
          .for("update");
        if (!row) throw notFound(id);
        if (row.isDefault) {
          throw new ApiError(
            409,
            "basemap_is_default",
            "The default basemap cannot be deleted. Make another basemap the default first.",
          );
        }
        // Maps that chose it fall back to the instance default (FK: set null, D-068).
        await tx.delete(schema.basemaps).where(eq(schema.basemaps.id, id));
        await notifyCatalog(tx, { entity: "basemap", id, action: "delete" });
        return row.thumbnailId;
      });
      await options.dropThumbnail?.(dropped);
    },

    async setDefault(id) {
      if (!UUID.test(id)) throw notFound(id);
      return db.transaction(async (tx) => {
        await tx.execute(LOCK);
        await getJson(tx, id);
        // Unset first: the partial unique index allows one default at a time.
        await tx
          .update(schema.basemaps)
          .set({ isDefault: false, updatedAt: new Date() })
          .where(sql`${schema.basemaps.isDefault} and ${schema.basemaps.id} <> ${id}`);
        await tx
          .update(schema.basemaps)
          .set({ isDefault: true, updatedAt: new Date() })
          .where(eq(schema.basemaps.id, id));
        await notifyCatalog(tx, { entity: "basemap", id, action: "update" });
        return getJson(tx, id);
      });
    },

    check: (type, url) => checkBasemap(fetchers, type, url),
  };
}
