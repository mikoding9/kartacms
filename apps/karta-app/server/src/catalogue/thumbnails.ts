/**
 * Thumbnails captured in the browser (D-123): PNG, JPEG or WebP, checked by
 * their first bytes, at most 512 KiB, stored under a new key each time
 * (rule 7). The one before is deleted at once: every request looks up which one the
 * item has, so nothing leads to it any more. So is that of a layer or map that is deleted. What is left over is for `cleanup`.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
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
    "image_too_large",
    `The image is larger than ${MAX_THUMBNAIL_BYTES / 1024} KiB.`,
  );

/** Checks the image: 400 invalid_image, 413 image_too_large. */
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
  /** The same for a map, for whoever may edit it (D-085, D-113). */
  forMap(
    mapId: string,
    contentType: string | undefined,
    bytes: Uint8Array,
    actor: MapActor | undefined,
  ): Promise<string>;
  /**
   * A map's current picture for the admin panel (D-152), to whoever may read the
   * map, whatever its visibility; null when it has none or the object is gone.
   */
  ofMap(
    mapId: string,
    actor: MapActor | undefined,
  ): Promise<{ body: ReadableStream<Uint8Array>; type: string; length?: number } | null>;
}

/**
 * Thumbnails of layers and maps (D-123). The item is checked before the
 * object is written, so a caller who may not edit it stores nothing; the row
 * is then pointed at the new object, checked again. No revision is bumped:
 * a thumbnail changes no tile and no map document.
 */
export function createThumbnailService(
  db: Db,
  storage: Pick<Storage, "put" | "get" | "delete">,
  maps: Pick<MapService, "checkEditable" | "setThumbnail" | "thumbnailOf">,
): ThumbnailService {
  const drop = thumbnailDropper(storage);

  /** Stores the image, and `point`s the item at it, which resolves to the one it had. */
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
    return `/pub/thumbnails/${id}`;
  }

  return {
    async forLayer(layerId, contentType, bytes, actor) {
      const { type } = checkThumbnail(contentType, bytes);
      await transact(db, (tx) => lockForChange(tx, actor, layerId));
      return replace(bytes, type, (id) =>
        transact(db, async (tx) => {
          const { layer } = await lockForChange(tx, actor, layerId);
          await tx
            .update(schema.layers)
            .set({ thumbnailId: id, thumbnailType: type })
            .where(eq(schema.layers.id, layerId));
          return layer.thumbnailId;
        }),
      );
    },

    async forMap(mapId, contentType, bytes, actor) {
      const { type } = checkThumbnail(contentType, bytes);
      await maps.checkEditable(mapId, actor);
      return replace(bytes, type, (id) => maps.setThumbnail(mapId, { id, type }, actor));
    },

    async ofMap(mapId, actor) {
      const thumbnail = await maps.thumbnailOf(mapId, actor);
      if (!thumbnail) return null;
      const object = await storage.get(thumbnailKey(thumbnail.id));
      if (!object) return null;
      return {
        body: object.body,
        type: thumbnail.type,
        ...(object.contentLength !== undefined ? { length: object.contentLength } : {}),
      };
    },
  };
}
