/**
 * The catalogue's own pictures (D-199): its logos and the picture behind its
 * heading. A picture is named `<uuid>.<type>`, so the setting that names one says
 * what it is too. Each gets a new name (rule 7); the worker's clean-up deletes
 * those that the setting doesn't name.
 */
import { randomUUID } from "node:crypto";
import { ApiError } from "../errors.js";
import type { Storage } from "../storage/types.js";
import {
  MAX_THUMBNAIL_BYTES,
  matchesType,
  type ThumbnailType,
  thumbnailType,
} from "./thumbnails.js";

export const IMAGE_USES = ["logo", "hero"] as const;
export type ImageUse = (typeof IMAGE_USES)[number];

export const MAX_IMAGE_BYTES: Record<ImageUse, number> = {
  logo: MAX_THUMBNAIL_BYTES,
  hero: 1024 * 1024,
};

export const IMAGE_EXTENSIONS = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
} as const satisfies Record<ThumbnailType, string>;

/** Also in the worker's clean-up (`_CATALOGUE_IMAGE_KEY`). */
export const IMAGE_NAME =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|webp)$/;

/** Relative to the storage prefix (rule 5). */
export const catalogueImageKey = (name: string): string => `catalogue/${name}`;

export const catalogueImageUrl = (name: string | null): string | null =>
  name ? `/pub/catalogue/images/${name}` : null;

export const catalogueImageTooLarge = (use: ImageUse) =>
  new ApiError(
    413,
    "image_too_large",
    `The image is larger than ${MAX_IMAGE_BYTES[use] / 1024} KiB.`,
  );

export interface CatalogueImage {
  body: ReadableStream<Uint8Array>;
  type: string;
  length: number | undefined;
}

/** A stored picture; null for a name that is none, or an object that is gone. */
export async function openCatalogueImage(
  storage: Pick<Storage, "get">,
  name: string,
): Promise<CatalogueImage | null> {
  const extension = IMAGE_NAME.exec(name)?.[1];
  const type = Object.entries(IMAGE_EXTENSIONS).find(([, e]) => e === extension)?.[0];
  if (!type) return null;
  const object = await storage.get(catalogueImageKey(name));
  return object && { body: object.body, type, length: object.contentLength };
}

/** Checks the picture by its first bytes and stores it; answers its name. */
export async function storeCatalogueImage(
  storage: Pick<Storage, "put">,
  use: ImageUse,
  contentType: string | undefined,
  bytes: Uint8Array,
): Promise<string> {
  const type = thumbnailType(contentType);
  if (bytes.byteLength > MAX_IMAGE_BYTES[use]) throw catalogueImageTooLarge(use);
  if (!type || !matchesType(bytes, type)) {
    throw new ApiError(
      400,
      "invalid_image",
      "Send a PNG, JPEG or WebP image as the body, with the matching Content-Type.",
    );
  }
  const name = `${randomUUID()}.${IMAGE_EXTENSIONS[type]}`;
  await storage.put(catalogueImageKey(name), bytes, { contentType: type });
  return name;
}
