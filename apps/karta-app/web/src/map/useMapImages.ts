/**
 * The images of a map's sprites, for the legend's icon swatches (D-160). The
 * returned function is a new one when the map changes, and once images that were
 * asked for too early have arrived, so what draws them draws again.
 */
import type { Map as MapLibreMap } from "maplibre-gl";
import { useEffect, useMemo, useState } from "react";
import type { GetImage } from "../legend/icon.ts";

export function useMapImages(map: MapLibreMap | null): GetImage {
  const [version, setVersion] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new version asks for a new function.
  const images = useMemo(() => {
    const missing = new Set<string>();
    const read: GetImage = (name) => {
      try {
        return map?.getImage(name) ?? undefined;
      } catch {
        // A map that is being removed has no style.
        return undefined;
      }
    };
    const get: GetImage = (name) => {
      const image = read(name);
      if (!image) missing.add(name);
      return image;
    };
    return { get, arrived: () => [...missing].some((name) => read(name) !== undefined) };
  }, [map, version]);

  useEffect(() => {
    if (!map) return;
    // Idle comes after the style's sprites have loaded.
    const onIdle = () => {
      if (images.arrived()) setVersion((value) => value + 1);
    };
    map.on("idle", onIdle);
    return () => {
      map.off("idle", onIdle);
    };
  }, [map, images]);

  return images.get;
}
