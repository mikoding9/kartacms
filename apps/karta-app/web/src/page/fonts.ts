/**
 * The fonts of a map's page (D-204). The bundled ones are files of this Karta, never
 * another server's, and are loaded only where a design names them.
 */
import { type MapDesign, uploadedFonts } from "@karta/job-types/map-page";
import { useEffect } from "react";

interface BundledFont {
  label: string;
  family: string;
  fallback: "sans-serif" | "serif" | "monospace";
  load: () => Promise<unknown>;
}

const already = () => Promise.resolve();

export const BUNDLED_FONTS: Record<string, BundledFont> = {
  inter: { label: "Inter", family: "Inter Variable", fallback: "sans-serif", load: already },
  "plus-jakarta-sans": {
    label: "Plus Jakarta Sans",
    family: "Plus Jakarta Sans Variable",
    fallback: "sans-serif",
    load: already,
  },
  outfit: {
    label: "Outfit",
    family: "Outfit Variable",
    fallback: "sans-serif",
    load: () => import("@fontsource-variable/outfit/index.css"),
  },
  nunito: {
    label: "Nunito",
    family: "Nunito Variable",
    fallback: "sans-serif",
    load: () => import("@fontsource-variable/nunito/index.css"),
  },
  "space-grotesk": {
    label: "Space Grotesk",
    family: "Space Grotesk Variable",
    fallback: "sans-serif",
    load: () => import("@fontsource-variable/space-grotesk/index.css"),
  },
  lora: {
    label: "Lora",
    family: "Lora Variable",
    fallback: "serif",
    load: () => import("@fontsource-variable/lora/index.css"),
  },
  "source-serif-4": {
    label: "Source Serif 4",
    family: "Source Serif 4 Variable",
    fallback: "serif",
    load: () => import("@fontsource-variable/source-serif-4/index.css"),
  },
  "playfair-display": {
    label: "Playfair Display",
    family: "Playfair Display Variable",
    fallback: "serif",
    load: () => import("@fontsource-variable/playfair-display/index.css"),
  },
  "roboto-slab": {
    label: "Roboto Slab",
    family: "Roboto Slab Variable",
    fallback: "serif",
    load: () => import("@fontsource-variable/roboto-slab/index.css"),
  },
  "jetbrains-mono": {
    label: "JetBrains Mono",
    family: "JetBrains Mono Variable",
    fallback: "monospace",
    load: () => import("@fontsource-variable/jetbrains-mono/index.css"),
  },
};

const UPLOADED = "upload:";
const uploadedFamily = (id: string) => `Karta ${id}`;

/** For `font-family`; null for a name this version doesn't know. */
export function fontFamily(name: string): string | null {
  if (name.startsWith(UPLOADED)) {
    return `"${uploadedFamily(name.slice(UPLOADED.length))}", ui-sans-serif, system-ui, sans-serif`;
  }
  const font = Object.hasOwn(BUNDLED_FONTS, name) ? BUNDLED_FONTS[name] : undefined;
  return font ? `"${font.family}", ${font.fallback}` : null;
}

function namesIn(design: MapDesign | null): string[] {
  const looks = [
    design?.look,
    ...(design?.panels ?? []).flatMap((panel) => [
      panel.look,
      ...panel.blocks.map((block) => block.look),
    ]),
  ];
  return [...new Set(looks.flatMap((look) => [look?.font, look?.headingFont]))].flatMap((name) =>
    name && !name.startsWith(UPLOADED) ? [name] : [],
  );
}

/** Loaded once for as long as the tab is open. A font that fails leaves its fallback. */
const loading = new Set<string>();

/** `load` gets an uploaded font's file. */
export function useFonts(design: MapDesign | null, load: (id: string) => Promise<ArrayBuffer>) {
  const names = namesIn(design).join();
  const uploaded = [...uploadedFonts(design)].join();
  useEffect(() => {
    for (const name of names.split(",")) {
      if (Object.hasOwn(BUNDLED_FONTS, name)) BUNDLED_FONTS[name]?.load().catch(() => {});
    }
  }, [names]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `load` only says how; the ids say what.
  useEffect(() => {
    if (typeof FontFace === "undefined") return;
    for (const id of uploaded.split(",").filter(Boolean)) {
      if (loading.has(id)) continue;
      loading.add(id);
      load(id)
        .then((file) => new FontFace(uploadedFamily(id), file).load())
        .then((face) => document.fonts.add(face))
        .catch(() => loading.delete(id));
    }
  }, [uploaded]);
}
