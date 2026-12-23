/**
 * Thumbnails captured in the browser (D-123): PNG, JPEG or WebP, checked by
 * their first bytes, at most 512 KiB, stored under a new key each time
 * (rule 7). The old object is left for `cleanup`.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { MapActor, MapService } from "../maps/service.js";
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

export interface ThumbnailService {
  /** Checks, stores and points the layer at a new thumbnail; returns its URL. Admins only (the guard). */
  forLayer(layerId: string, contentType: string | undefined, bytes: Uint8Array): Promise<string>;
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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const layerNotFound = (id: string) =>
  new ApiError(404, "layer_not_found", `No layer with id ${id}.`);

/**
 * Thumbnails of layers and maps (D-123). The item is checked before the
 * object is written, so a caller who may not edit it stores nothing; the row
 * is then pointed at the new object, checked again. No revision is bumped:
 * a thumbnail changes no tile and no map document.
 */
export function createThumbnailService(
  db: Db,
  storage: Pick<Storage, "put" | "get">,
  maps: Pick<MapService, "checkEditable" | "setThumbnail" | "thumbnailOf">,
): ThumbnailService {
  return {
    async forLayer(layerId, contentType, bytes) {
      const { type } = checkThumbnail(contentType, bytes);
      const exists = async () =>
        UUID.test(layerId) &&
        (
          await db
            .select({ id: schema.layers.id })
            .from(schema.layers)
            .where(eq(schema.layers.id, layerId))
        ).length > 0;
      if (!(await exists())) throw layerNotFound(layerId);
      const id = await storeThumbnail(storage, bytes, type);
      const updated = await db
        .update(schema.layers)
        .set({ thumbnailId: id, thumbnailType: type })
        .where(eq(schema.layers.id, layerId))
        .returning({ id: schema.layers.id });
      if (updated.length === 0) throw layerNotFound(layerId);
      return `/pub/thumbnails/${id}`;
    },

    async forMap(mapId, contentType, bytes, actor) {
      const { type } = checkThumbnail(contentType, bytes);
      await maps.checkEditable(mapId, actor);
      const id = await storeThumbnail(storage, bytes, type);
      await maps.setThumbnail(mapId, { id, type }, actor);
      return `/pub/thumbnails/${id}`;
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
