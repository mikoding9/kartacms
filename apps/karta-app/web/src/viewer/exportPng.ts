/**
 * Download PNG (D-136): the current view from MapLibre's canvas, with the
 * map's title and the attribution drawn on it, made in the browser.
 *
 * The WebGL canvas keeps its pixels only while the frame is being drawn, so
 * they are copied in the "render" event of a repaint, not later.
 */
import type { Map as MapLibreMap } from "maplibre-gl";

/** Draws the title (top left) and attribution (bottom right) on a copy of the map. */
export function composeImage(
  source: CanvasImageSource & { width: number; height: number },
  options: { title: string; attribution: string; pixelRatio: number },
  doc: Document = document,
): HTMLCanvasElement {
  const canvas = doc.createElement("canvas");
  canvas.width = source.width;
  canvas.height = source.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("No 2D canvas.");
  ctx.drawImage(source, 0, 0);
  const r = options.pixelRatio;
  const pad = 6 * r;

  const label = (
    text: string,
    size: number,
    weight: string,
    x: number,
    y: number,
    align: "left" | "right",
  ) => {
    ctx.font = `${weight} ${size * r}px system-ui, sans-serif`;
    ctx.textBaseline = "top";
    const width = Math.min(ctx.measureText(text).width, canvas.width - 4 * pad);
    const height = size * r * 1.3;
    const left = align === "left" ? x : x - width - 2 * pad;
    ctx.fillStyle = "rgba(255, 255, 255, 0.85)";
    ctx.fillRect(left, y, width + 2 * pad, height + pad);
    ctx.fillStyle = "#111827";
    ctx.textAlign = "left";
    ctx.fillText(text, left + pad, y + pad / 2, width);
  };

  if (options.title) label(options.title, 16, "600", pad, pad, "left");
  if (options.attribution) {
    const size = 11;
    label(
      options.attribution,
      size,
      "400",
      canvas.width - pad,
      canvas.height - size * r * 1.3 - 2 * pad,
      "right",
    );
  }
  return canvas;
}

/** The attribution as plain text, from the map's attribution control. */
export function attributionText(container: HTMLElement): string {
  const inner = container.querySelector(".maplibregl-ctrl-attrib-inner");
  return (inner?.textContent ?? "").replace(/\s+/g, " ").trim();
}

/** A safe file name from the map's slug or title. */
export function pngFileName(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return `${base || "map"}.png`;
}

/** Saves the current view as a PNG; resolves once the download has started. */
export function downloadPng(map: MapLibreMap, title: string, fileName: string): Promise<void> {
  return new Promise((resolve, reject) => {
    map.once("render", () => {
      try {
        const canvas = composeImage(map.getCanvas(), {
          title,
          attribution: attributionText(map.getContainer()),
          pixelRatio: map.getPixelRatio(),
        });
        canvas.toBlob((blob) => {
          if (!blob) {
            reject(new Error("The image could not be made."));
            return;
          }
          const url = URL.createObjectURL(blob);
          const link = document.createElement("a");
          link.href = url;
          link.download = fileName;
          document.body.append(link);
          link.click();
          link.remove();
          setTimeout(() => URL.revokeObjectURL(url), 10_000);
          resolve();
        }, "image/png");
      } catch (error) {
        // A canvas tainted by a basemap without CORS cannot be read.
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    map.triggerRepaint();
  });
}
