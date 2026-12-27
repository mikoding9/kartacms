/**
 * Download PNG (D-136): the current view from MapLibre's canvas, with the
 * map's title and the attribution drawn on it, made in the browser.
 *
 * The WebGL canvas keeps its pixels only while the frame is being drawn, so
 * they are copied in the "render" event of a repaint, not later.
 */
import type { Map as MapLibreMap } from "maplibre-gl";
import { drawLegend, type LegendItem } from "../legend/drawLegend.ts";
import type { GetImage } from "../legend/icon.ts";

/** Draws the title (top left), attribution (bottom right) and legend (bottom left) on a copy of the map. */
export function composeImage(
  source: CanvasImageSource & { width: number; height: number },
  options: {
    title: string;
    attribution: string;
    pixelRatio: number;
    /** The layers to explain, in order (D-160). */
    legend?: readonly LegendItem[];
    getImage?: GetImage;
    /** The colour behind the map (D-230), where the canvas is empty. */
    background?: string | undefined;
  },
  doc: Document = document,
): HTMLCanvasElement {
  const canvas = doc.createElement("canvas");
  canvas.width = source.width;
  canvas.height = source.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("No 2D canvas.");
  if (options.background) {
    ctx.fillStyle = options.background;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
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
    return { left, top: y, bottom: y + height + pad };
  };

  const title = options.title ? label(options.title, 16, "600", pad, pad, "left") : null;
  let attribution: ReturnType<typeof label> | null = null;
  if (options.attribution) {
    const size = 11;
    attribution = label(
      options.attribution,
      size,
      "400",
      canvas.width - pad,
      canvas.height - size * r * 1.3 - 2 * pad,
      "right",
    );
  }
  if (options.legend && options.legend.length > 0) {
    const maxWidth = canvas.width / 2;
    // Above the attribution where that reaches under the panel.
    const covered = attribution !== null && attribution.left < pad + maxWidth;
    const bottom = covered && attribution ? attribution.top - pad : canvas.height - pad;
    const top = title ? title.bottom + pad : pad;
    drawLegend(ctx, options.legend, {
      left: pad,
      bottom,
      maxWidth,
      // At most half of the picture: it is a map first.
      maxHeight: Math.min(bottom - top, canvas.height / 2),
      scale: r,
      getImage: options.getImage ?? (() => null),
    });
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
export function downloadPng(
  map: MapLibreMap,
  title: string,
  fileName: string,
  legend: readonly LegendItem[] = [],
  background?: string | undefined,
): Promise<void> {
  return new Promise((resolve, reject) => {
    map.once("render", () => {
      try {
        const canvas = composeImage(map.getCanvas(), {
          title,
          attribution: attributionText(map.getContainer()),
          pixelRatio: map.getPixelRatio(),
          legend,
          background,
          getImage: (name) => map.getImage(name),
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
        // Out of memory, mostly. WebGL never draws what a site doesn't share (CORS).
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    map.triggerRepaint();
  });
}
