/**
 * Thumbnails taken from a MapLibre map in the browser (D-123).
 *
 * - The map is not created with `preserveDrawingBuffer: true`: that keeps a copy
 *   of every frame for the life of the map, which costs memory and frame time on
 *   every editor and preview, for a picture taken now and then. Instead a capture
 *   asks for one frame (`triggerRepaint`) and copies the WebGL canvas inside that
 *   frame's `render` event, while its drawing buffer still holds the picture.
 * - The copy is cropped to 16:10 around the centre (cover) and scaled down to at
 *   most 640 × 400, never up.
 * - It is encoded as WebP where the browser can (a browser that cannot answers
 *   PNG instead), else PNG, else JPEG, whichever first fits the server's 512 KiB.
 * - A canvas tainted by a basemap from another origin throws on encoding; the
 *   caller decides whether that is silent (Save in the map editor) or shown.
 */
import { ApiError, api } from "../api/client.ts";
import type { ThumbnailResponse } from "../api/types.ts";

export const THUMBNAIL_WIDTH = 640;
export const THUMBNAIL_HEIGHT = 400;
/** The server's limit (413 `file_too_large` above it). */
export const MAX_THUMBNAIL_BYTES = 512 * 1024;
/** How long a capture waits for the map to draw a frame (a hidden tab draws none). */
const CAPTURE_TIMEOUT_MS = 2_000;

/** The part of the source to copy (sx, sy, sw, sh) and the size to draw it at. */
export interface CropBox {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  width: number;
  height: number;
}

/** A centred crop of a `sourceWidth` × `sourceHeight` picture to the target's aspect, scaled down to fit it. */
export function coverCrop(
  sourceWidth: number,
  sourceHeight: number,
  maxWidth = THUMBNAIL_WIDTH,
  maxHeight = THUMBNAIL_HEIGHT,
): CropBox | null {
  if (!(sourceWidth > 0 && sourceHeight > 0 && maxWidth > 0 && maxHeight > 0)) return null;
  const aspect = maxWidth / maxHeight;
  let sw = sourceWidth;
  let sh = sourceHeight;
  if (sourceWidth / sourceHeight > aspect) sw = Math.max(1, Math.round(sourceHeight * aspect));
  else sh = Math.max(1, Math.round(sourceWidth / aspect));
  const scale = Math.min(1, maxWidth / sw);
  return {
    sx: Math.floor((sourceWidth - sw) / 2),
    sy: Math.floor((sourceHeight - sh) / 2),
    sw,
    sh,
    width: Math.max(1, Math.round(sw * scale)),
    height: Math.max(1, Math.round(sh * scale)),
  };
}

export type CanvasFactory = (width: number, height: number) => HTMLCanvasElement;

const createCanvas: CanvasFactory = (width, height) => {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
};

/** Copies `source`, cropped and scaled down, onto a new canvas. Synchronous, so it can run inside a frame. */
export function drawThumbnail(
  source: CanvasImageSource & { width: number; height: number },
  create: CanvasFactory = createCanvas,
  /** What shows where the source draws nothing: the colour behind the map (D-230). */
  background?: string,
): HTMLCanvasElement {
  const box = coverCrop(source.width, source.height);
  if (!box) throw new Error("The map has no size.");
  const target = create(box.width, box.height);
  const context = target.getContext("2d");
  if (!context) throw new Error("This browser cannot draw the thumbnail.");
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  if (background) {
    context.fillStyle = background;
    context.fillRect(0, 0, box.width, box.height);
  }
  context.drawImage(source, box.sx, box.sy, box.sw, box.sh, 0, 0, box.width, box.height);
  return target;
}

function toBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob(resolve, type, quality);
    } catch (error) {
      // A tainted canvas throws a SecurityError here.
      reject(error);
    }
  });
}

/** WebP where the browser encodes it, else PNG, else JPEG: the first that fits 512 KiB. */
export async function encodeThumbnail(canvas: HTMLCanvasElement): Promise<Blob> {
  const attempts: [type: string, quality: number | undefined][] = [
    ["image/webp", 0.85],
    ["image/png", undefined],
    ["image/jpeg", 0.85],
  ];
  for (const [type, quality] of attempts) {
    const blob = await toBlob(canvas, type, quality);
    // A browser without the encoder answers PNG: skip it here and try the next type.
    if (blob && blob.type === type && blob.size > 0 && blob.size <= MAX_THUMBNAIL_BYTES) {
      return blob;
    }
  }
  throw new Error("The thumbnail could not be made small enough.");
}

/** The parts of a MapLibre map a capture uses. */
export interface CapturableMap {
  getCanvas(): HTMLCanvasElement;
  once(type: "render", listener: () => void): unknown;
  triggerRepaint(): void;
}

/**
 * Draws one frame and takes the thumbnail from it. Rejects when the map draws no
 * frame in time, or when the picture cannot be read (a tainted canvas).
 */
export function captureMap(
  map: CapturableMap,
  options: { timeoutMs?: number; create?: CanvasFactory; background?: string | undefined } = {},
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      done = true;
      reject(new Error("The map did not draw in time."));
    }, options.timeoutMs ?? CAPTURE_TIMEOUT_MS);
    map.once("render", () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      let copy: HTMLCanvasElement;
      try {
        // Inside the frame: the drawing buffer still holds this frame's picture.
        copy = drawThumbnail(map.getCanvas(), options.create, options.background);
      } catch (error) {
        reject(error);
        return;
      }
      encodeThumbnail(copy).then(resolve, reject);
    });
    map.triggerRepaint();
  });
}

/** PUTs the image to `/api/{maps|layers|basemaps}/{id}/thumbnail`; answers the new thumbnail URL. */
export async function uploadThumbnail(
  item: { kind: "map" | "layer" | "basemap"; id: string },
  image: Blob,
): Promise<string | null> {
  const path = `/api/${item.kind}s/${encodeURIComponent(item.id)}/thumbnail`;
  const result = await api<ThumbnailResponse>(path, { method: "PUT", body: image });
  return result?.thumbnailUrl ?? null;
}

/**
 * A map's picture (D-230). `automatic`: the editor's own, which the server doesn't
 * store while the map has one that someone chose; the answer then says `chosen`
 * and names that one. `replace`: the editor's own in place of the chosen one, for
 * "Back to the automatic picture", so that the map is never without a picture.
 */
export async function uploadMapThumbnail(
  mapId: string,
  image: Blob,
  how: "chosen" | "automatic" | "replace",
): Promise<{ thumbnailUrl: string | null; chosen: boolean }> {
  const automatic = how !== "chosen";
  const query =
    how === "chosen" ? "" : `?automatic=true${how === "replace" ? "&replace=true" : ""}`;
  const path = `/api/maps/${encodeURIComponent(mapId)}/thumbnail${query}`;
  const result = await api<ThumbnailResponse>(path, { method: "PUT", body: image });
  return { thumbnailUrl: result?.thumbnailUrl ?? null, chosen: result?.chosen ?? !automatic };
}

/** What the author can choose as a map's picture: what the server takes. */
export const THUMBNAIL_ACCEPT = "image/png,image/jpeg,image/webp";
const NOT_A_PICTURE = "This file can't be read as a picture. Use PNG, JPEG or WebP.";
/** Smaller than half the thumbnail's size, a picture shows blurred in the lists. */
export const MIN_THUMBNAIL_WIDTH = 320;
export const MIN_THUMBNAIL_HEIGHT = 200;

/**
 * A picture of the author's own as a thumbnail (D-230): cropped and made smaller
 * as the editor's own are, which also leaves out what a camera wrote into the file.
 */
export async function thumbnailFromFile(file: Blob): Promise<Blob> {
  // Not an SVG or a GIF, though the browser could draw them: the server takes these three.
  if (!THUMBNAIL_ACCEPT.split(",").includes(file.type)) throw new Error(NOT_A_PICTURE);
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode().catch(() => {
      throw new Error(NOT_A_PICTURE);
    });
    const size = { width: image.naturalWidth, height: image.naturalHeight };
    if (size.width < MIN_THUMBNAIL_WIDTH || size.height < MIN_THUMBNAIL_HEIGHT) {
      throw new Error(
        `This picture is too small. Use one of at least ${MIN_THUMBNAIL_WIDTH} by ${MIN_THUMBNAIL_HEIGHT} pixels.`,
      );
    }
    return await encodeThumbnail(drawThumbnail(Object.assign(image, size)));
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** An object URL to show the image just taken; null where the browser cannot make one. */
export function previewUrl(image: Blob): string | null {
  try {
    return typeof URL.createObjectURL === "function" ? URL.createObjectURL(image) : null;
  } catch {
    return null;
  }
}

/** Why a capture failed, in words for the panel. */
export function captureErrorMessage(error: unknown): string {
  if (error instanceof DOMException && error.name === "SecurityError") {
    return "The basemap does not allow taking a picture of the map. Choose another basemap, or No basemap, and try again.";
  }
  if (error instanceof ApiError) return error.message;
  return "The thumbnail could not be saved. Try again.";
}
