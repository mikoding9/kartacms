/**
 * A basemap alone on a map, in the form that adds or edits it (D-198): it shows that the
 * address works in a browser too, and the view on Save becomes the basemap's picture. Every
 * preview starts at the same place, so that the pictures compare.
 */
import "maplibre-gl/dist/maplibre-gl.css";
import {
  AttributionControl,
  Map as MapLibreMap,
  NavigationControl,
  type StyleSpecification,
  setWorkerUrl,
} from "maplibre-gl";
import maplibreWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import { useEffect, useRef, useState } from "react";
import type { Basemap } from "../api/types.ts";

setWorkerUrl(maplibreWorkerUrl);

/** Lisbon: streets, water, parks and labels in one view. */
export const PICTURE_VIEW = { center: [-9.15, 38.715] as [number, number], zoom: 11.5 };

/** The basemap as a MapLibre style; raster tiles as the server writes them (assemble.ts). */
export function previewStyle({
  type,
  url,
}: Pick<Basemap, "type" | "url">): string | StyleSpecification {
  if (type === "vector_style") return url;
  const tms = url.includes("{-y}");
  return {
    version: 8,
    sources: {
      basemap: {
        type: "raster",
        tiles: [tms ? url.replaceAll("{-y}", "{y}") : url],
        tileSize: 256,
        ...(tms ? { scheme: "tms" as const } : {}),
      },
    },
    layers: [{ id: "basemap", type: "raster", source: "basemap" }],
  };
}

export default function BasemapPreview({
  type,
  url,
  onMap,
  onMoved,
}: Pick<Basemap, "type" | "url"> & {
  /** The map while there is one. Must be stable, as `onMoved`. */
  onMap: (map: MapLibreMap | null) => void;
  /** The person chose another view. */
  onMoved: () => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (!container.current) return;
    setProblem(null);
    let map: MapLibreMap;
    try {
      map = new MapLibreMap({
        container: container.current,
        style: previewStyle({ type, url }),
        ...PICTURE_VIEW,
        attributionControl: false,
      });
    } catch {
      setProblem("This browser cannot show maps (WebGL unavailable).");
      return;
    }
    map.addControl(new NavigationControl({ showCompass: false }), "top-right");
    map.addControl(new AttributionControl({ compact: true }), "bottom-right");
    map.on("error", () =>
      setProblem("Some of this basemap could not be loaded here. Maps may show it with gaps."),
    );
    map.on("movestart", (event) => {
      if (event.originalEvent) onMoved();
    });
    onMap(map);
    return () => {
      onMap(null);
      map.remove();
    };
  }, [type, url, onMap, onMoved]);

  return (
    <>
      <section aria-label="Basemap preview" className="absolute inset-0">
        <div ref={container} className="h-full w-full" />
      </section>
      {problem && (
        <p
          role="alert"
          className="absolute inset-x-2 top-2 mr-10 rounded-md bg-surface/90 px-2 py-1 text-xs text-neutral-900 shadow"
        >
          {problem}
        </p>
      )}
    </>
  );
}
