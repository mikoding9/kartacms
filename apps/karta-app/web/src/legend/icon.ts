/** An icon of the style's sprites as a small canvas, for the swatches and the PNG. */

/** What the legend reads of the image `map.getImage(name)` returns. */
export interface LegendImage {
  data: { width: number; height: number; data: Uint8Array | Uint8ClampedArray } | null;
  sdf?: boolean | undefined;
}

/**
 * The image by name, or undefined while it is not there. A new function
 * redraws the icons: pass one when images may have arrived.
 */
export type GetImage = (name: string) => LegendImage | null | undefined;

/** Larger images are not icons, and copying one takes long. */
const MAX_SIDE = 512;

/**
 * The image as MapLibre draws it: a recolourable one (an SDF, D-149) in
 * `color`. Null when it is missing, cannot be drawn, or needs a colour that is
 * not known: the neutral mark then takes its place.
 */
export function iconCanvas(
  getImage: GetImage,
  name: string,
  color: string | null,
): HTMLCanvasElement | null {
  const image = getImage(name);
  const pixels = image?.data;
  if (image?.sdf && color === null) return null;
  if (!pixels || !(pixels.width > 0 && pixels.height > 0)) return null;
  const { width, height, data } = pixels;
  if (width > MAX_SIDE || height > MAX_SIDE || data.length !== width * height * 4) return null;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const out = ctx.createImageData(width, height);
  out.data.set(data);
  if (image.sdf) {
    // Alpha holds the distance to the shape's edge: 0.75 on it, 1/8 a pixel.
    for (let i = 3; i < out.data.length; i += 4) {
      out.data[i] = (((data[i] as number) / 255 - 0.75) * 8 + 0.5) * 255;
    }
  }
  ctx.putImageData(out, 0, 0);
  if (image.sdf && color !== null) {
    ctx.globalCompositeOperation = "source-in";
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, width, height);
  }
  return canvas;
}
