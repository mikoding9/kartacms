/**
 * Thumbnails captured in the browser (D-123): PNG, JPEG or WebP, checked by
 * their first bytes, at most 512 KiB, stored under a new key each time
 * (rule 7). The one before is deleted at once: every request looks up which one the
 * item has, so nothing leads to it any more. So is that of a layer or map that is deleted. What is left over is for `cleanup`.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { basemapThumbnailUrl } from "../basemaps/service.js";
import type { Db } from "../db/client.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError, notThere } from "../errors.js";
import type { MapActor, MapService } from "../maps/service.js";
import { lockForChange, type Manager } from "../permissions/manage.js";
import type { Storage } from "../storage/types.js";

export const MAX_THUMBNAIL_BYTES = 512 * 1024;
export const THUMBNAIL_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export type ThumbnailType = (typeof THUMBNAIL_TYPES)[number];

/** Relative to the storage prefix (rule 5). */
export const thumbnailKey = (id: string): string => `thumbnails/${id}`;

const startsWith = (bytes: Uint8Array, prefix: readonly number[], at = 0) =>
  bytes.length >= at + prefix.length && prefix.every((b, i) => bytes[at + i] === b);

const ascii = (text: string) => [...text].map((c) => c.charCodeAt(0));

/** Whether the bytes are an image of the type, by their signature. */
export function matchesType(bytes: Uint8Array, type: ThumbnailType): boolean {
  switch (type) {
    case "image/png":
      return startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case "image/jpeg":
      return startsWith(bytes, [0xff, 0xd8, 0xff]);
    case "image/webp":
      return startsWith(bytes, ascii("RIFF")) && startsWith(bytes, ascii("WEBP"), 8);
  }
}

/** The media type of a Content-Type header, if it is one a thumbnail may have. */
export function thumbnailType(header: string | undefined): ThumbnailType | undefined {
  const type = header?.split(";")[0]?.trim().toLowerCase();
  return THUMBNAIL_TYPES.find((t) => t === type);
}

export const imageTooLarge = () =>
  new ApiError(
    413,
    "file_too_large",
    `The image is larger than ${MAX_THUMBNAIL_BYTES / 1024} KiB.`,
  );

/** Checks the image: 400 invalid_image, 413 file_too_large. */
export function checkThumbnail(
  contentType: string | undefined,
  bytes: Uint8Array,
): { type: ThumbnailType } {
  const type = thumbnailType(contentType);
  if (!type) {
    throw new ApiError(
      400,
      "invalid_image",
      "Send the image as the body, with Content-Type image/png, image/jpeg or image/webp.",
    );
  }
  if (bytes.byteLength > MAX_THUMBNAIL_BYTES) throw imageTooLarge();
  if (!matchesType(bytes, type)) {
    throw new ApiError(
      400,
      "invalid_image",
      `The body is not a ${type.slice(6).toUpperCase()} image.`,
    );
  }
  return { type };
}

/** Stores the image under a new key; returns its id. */
export async function storeThumbnail(
  storage: Pick<Storage, "put">,
  bytes: Uint8Array,
  type: ThumbnailType,
): Promise<string> {
  const id = randomUUID();
  await storage.put(thumbnailKey(id), bytes, { contentType: type });
  return id;
}

/** Deletes a picture nothing points at any more, best effort: what stays is for the clean-up. */
export const thumbnailDropper =
  (storage: Pick<Storage, "delete">) =>
  async (id: string | null): Promise<void> => {
    if (id) await storage.delete(thumbnailKey(id)).catch(() => undefined);
  };

export interface ThumbnailService {
  /**
   * Checks, stores and points the layer at a new thumbnail; returns its URL. For
   * whoever manages the layer (D-169); null is the server itself.
   */
  forLayer(
    layerId: string,
    contentType: string | undefined,
    bytes: Uint8Array,
    actor: Manager | null,
  ): Promise<string>;
  /**
   * The same for a map, for whoever may edit it (D-085, D-113). With `automatic`,
   * the editor's own picture at a save: a picture that someone chose stays, and
   * the answer is that one's URL, with `kept` (D-230); with `replace` too, it takes
   * the chosen one's place.
   */
  forMap(
    mapId: string,
    contentType: string | undefined,
    bytes: Uint8Array,
    actor: MapActor | undefined,
    options?: { automatic?: boolean | undefined; replace?: boolean | undefined },
  ): Promise<{ url: string; chosen: boolean; kept: boolean }>;
  /** Takes a map's picture off and deletes it, for whoever may edit the map (D-230). */
  removeFromMap(mapId: string, actor: MapActor | undefined): Promise<void>;
  /**
   * A map's current picture for the admin panel (D-152), to whoever may read the
   * map, whatever its visibility; null when it has none or the object is gone.
   */
  ofMap(mapId: string, actor: MapActor | undefined): Promise<StoredThumbnail | null>;
  /** The same as `forMap` for a basemap (D-198); the caller has checked for an admin. */
  forBasemap(
    basemapId: string,
    contentType: string | undefined,
    bytes: Uint8Array,
  ): Promise<string>;
  /** A basemap's picture, for anyone signed in; null when it has none or the object is gone. */
  ofBasemap(basemapId: string): Promise<StoredThumbnail | null>;
}

export interface StoredThumbnail {
  body: ReadableStream<Uint8Array>;
  type: string;
  length?: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The basemap's picture, or 404; `lock` for a change of it. */
async function basemapThumbnail(db: Pick<Db, "select">, id: string, lock = false) {
  const query = db
    .select({ id: schema.basemaps.thumbnailId, type: schema.basemaps.thumbnailType })
    .from(schema.basemaps)
    .where(eq(schema.basemaps.id, id));
  const [row] = UUID.test(id) ? await (lock ? query.for("update") : query) : [];
  if (!row) throw notThere("basemap", id);
  return row;
}

/**
 * Thumbnails of layers, maps and basemaps (D-123, D-198). The item is checked before the
 * object is written, so a caller who may not edit it stores nothing; the row
 * is then pointed at the new object, checked again. No revision is bumped:
 * a thumbnail changes no tile and no map document.
 */
export function createThumbnailService(
  db: Db,
  storage: Pick<Storage, "put" | "get" | "delete">,
  maps: Pick<MapService, "checkEditable" | "setThumbnail" | "clearThumbnail" | "thumbnailOf">,
): ThumbnailService {
  const drop = thumbnailDropper(storage);

  /** Stores the image, and `point`s the item at it, which resolves to the one it had. Returns its id. */
  async function replace(
    bytes: Uint8Array,
    type: ThumbnailType,
    point: (id: string) => Promise<string | null>,
  ): Promise<string> {
    const id = await storeThumbnail(storage, bytes, type);
    const before = await point(id).catch(async (e: unknown) => {
      // Refused, so nothing points at it. After any other error it may be the item's
      // picture all the same, with the answer lost: the clean-up looks.
      if (e instanceof ApiError) await drop(id);
      throw e;
    });
    await drop(before);
    return id;
  }

  async function open(id: string, type: string): Promise<StoredThumbnail | null> {
    const object = await storage.get(thumbnailKey(id));
    if (!object) return null;
    return {
      body: object.body,
      type,
      ...(object.contentLength !== undefined ? { length: object.contentLength } : {}),
    };
  }

  return {
    async forLayer(layerId, contentType, bytes, actor) {
      const { type } = checkThumbnail(contentType, bytes);
      await transact(db, (tx) => lockForChange(tx, actor, layerId));
      const stored = await replace(bytes, type, (id) =>
        transact(db, async (tx) => {
          const { layer } = await lockForChange(tx, actor, layerId);
          await tx
            .update(schema.layers)
            .set({ thumbnailId: id, thumbnailType: type })
            .where(eq(schema.layers.id, layerId));
          return layer.thumbnailId;
        }),
      );
      return `/pub/thumbnails/${stored}`;
    },

    async forMap(
      mapId,
      contentType,
      bytes,
      actor,
      { automatic = false, replace: instead = false } = {},
    ) {
      const { type } = checkThumbnail(contentType, bytes);
      await maps.checkEditable(mapId, actor);
      let kept: string | undefined;
      const stored = await replace(bytes, type, async (id) => {
        const result = await maps.setThumbnail(
          mapId,
          { id, type, chosen: !automatic, replace: instead },
          actor,
        );
        if ("before" in result) return result.before;
        // The chosen one stays, and the new object is the one to delete.
        kept = result.kept;
        return id;
      });
      return {
        url: `/pub/thumbnails/${kept ?? stored}`,
        chosen: kept !== undefined || !automatic,
        kept: kept !== undefined,
      };
    },

    async removeFromMap(mapId, actor) {
      await drop(await maps.clearThumbnail(mapId, actor));
    },

    async ofMap(mapId, actor) {
      const thumbnail = await maps.thumbnailOf(mapId, actor);
      return thumbnail ? open(thumbnail.id, thumbnail.type) : null;
    },

    async forBasemap(basemapId, contentType, bytes) {
      const { type } = checkThumbnail(contentType, bytes);
      await basemapThumbnail(db, basemapId);
      const stored = await replace(bytes, type, (id) =>
        transact(db, async (tx) => {
          const before = await basemapThumbnail(tx, basemapId, true);
          await tx
            .update(schema.basemaps)
            .set({ thumbnailId: id, thumbnailType: type })
            .where(eq(schema.basemaps.id, basemapId));
          return before.id;
        }),
      );
      return basemapThumbnailUrl(basemapId, stored) ?? "";
    },

    async ofBasemap(basemapId) {
      const { id, type } = await basemapThumbnail(db, basemapId);
      return id && type ? open(id, type) : null;
    },
  };
}
