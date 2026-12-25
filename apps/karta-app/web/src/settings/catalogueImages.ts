/**
 * The catalogue's pictures (D-199) and those on maps' pages (D-203), made smaller in the browser before they are
 * sent. Drawing them anew also turns an SVG, which can hold scripts, into plain
 * pixels, and leaves out what a camera wrote into the file, such as the place.
 */
import { api } from "../api/client.ts";

export type ImageUse = "logo" | "hero";

interface Rule {
  width: number;
  height: number;
  /** The server's limit. */
  maxBytes: number;
  /** Tried in turn, until one fits. */
  formats: [type: string, quality?: number][];
}

const RULES: Record<ImageUse | "page", Rule> = {
  // Often a logo: PNG keeps it see-through where WebP can't be written.
  page: {
    width: 1600,
    height: 1600,
    maxBytes: 2 * 1024 * 1024,
    formats: [["image/webp", 0.88], ["image/png"], ["image/webp", 0.6], ["image/jpeg", 0.8]],
  },
  // Shown 36 px high; sharp on any screen, and as sharp edges need it.
  logo: {
    width: 800,
    height: 200,
    maxBytes: 512 * 1024,
    formats: [["image/png"], ["image/webp", 0.9]],
  },
  hero: {
    width: 1920,
    height: 1200,
    maxBytes: 1024 * 1024,
    formats: [
      ["image/webp", 0.82],
      ["image/webp", 0.6],
      ["image/jpeg", 0.82],
      ["image/jpeg", 0.6],
    ],
  },
};

export const ACCEPT = "image/png,image/jpeg,image/webp,image/svg+xml,image/avif,image/gif";

/** The size to draw at: inside the rule's box, and never larger unless it is a drawing. */
export function fitInside(
  source: { width: number; height: number },
  box: { width: number; height: number },
  scalable: boolean,
): { width: number; height: number } {
  const scale = Math.min(box.width / source.width, box.height / source.height);
  const used = scalable ? scale : Math.min(1, scale);
  return {
    width: Math.max(1, Math.round(source.width * used)),
    height: Math.max(1, Math.round(source.height * used)),
  };
}

const NOT_AN_IMAGE = "This file can't be read as a picture. Use PNG, JPEG, WebP or SVG.";

export async function shrink(file: File, use: ImageUse | "page"): Promise<Blob> {
  const rule = RULES[use];
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode().catch(() => {
      throw new Error(NOT_AN_IMAGE);
    });
    const svg = file.type === "image/svg+xml";
    // An SVG may state no size of its own.
    const size = { width: image.naturalWidth || 300, height: image.naturalHeight || 150 };
    const canvas = document.createElement("canvas");
    Object.assign(canvas, fitInside(size, rule, svg));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("This browser can't prepare the picture.");
    context.imageSmoothingQuality = "high";
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    for (const [type, quality] of rule.formats) {
      const blob = await new Promise<Blob | null>((resolve, reject) => {
        try {
          canvas.toBlob(resolve, type, quality);
        } catch {
          reject(new Error("This SVG can't be used: it holds more than a drawing. Try a PNG."));
        }
      });
      // A browser that can't write the type answers PNG: try the next.
      if (blob?.type === type && blob.size <= rule.maxBytes) return blob;
    }
    throw new Error("This picture can't be made small enough. Try a simpler one.");
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Sends the picture; answers the name that the setting then uses. */
export async function sendImage(use: ImageUse, blob: Blob): Promise<string> {
  const path = `/api/settings/catalogue/images/${use}`;
  return (await api<{ image: string }>(path, { method: "POST", body: blob })).image;
}

/** A saved picture, for admins also while the catalogue is off. */
export const savedImageUrl = (name: string) => `/api/settings/catalogue/images/${name}`;
