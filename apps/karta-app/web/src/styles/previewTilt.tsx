/** What the form reads and changes of the preview beside it: its tilt (D-234), and which drawings its zoom shows. */
import type { Map as MapLibreMap } from "maplibre-gl";
import { createContext, useContext, useEffect, useState } from "react";
import { LuBox, LuSquare } from "react-icons/lu";
import { Button } from "../ui/index.tsx";

/** The preview's map; null where the form has none of its own beside it. */
export const PreviewMap = createContext<MapLibreMap | null>(null);

/** The ids of the drawings that aren't drawn at the preview's zoom; none where there is no preview. */
export function useOutOfZoom(
  drawings: readonly { id: string; minZoom?: number | null; maxZoom?: number | null }[],
): ReadonlySet<string> {
  const map = useContext(PreviewMap);
  const [zoom, setZoom] = useState<number | null>(null);
  // Only what a limit can tell apart: a zoom is many events, and mostly changes nothing here.
  const key = drawings
    .flatMap(({ minZoom, maxZoom }) => [minZoom, maxZoom])
    .filter((limit) => typeof limit === "number")
    .join();
  useEffect(() => {
    const steps = key === "" ? [] : key.split(",").map(Number);
    if (!map || steps.length === 0) return setZoom(null);
    // The highest limit passed stands for the zoom; under all of them it is -1.
    const read = () => {
      const now = map.getZoom();
      setZoom(Math.max(-1, ...steps.filter((step) => step <= now)));
    };
    read();
    map.on("zoom", read);
    return () => {
      map.off("zoom", read);
    };
  }, [map, key]);
  return new Set(
    zoom === null
      ? []
      : drawings
          // MapLibre draws from the first zoom on, and up to the second.
          .filter(({ minZoom, maxZoom }) => zoom < (minZoom ?? -1) || zoom >= (maxZoom ?? 25))
          .map((drawing) => drawing.id),
  );
}

const TILT = 55;
/** Less than this still looks flat. */
const FLAT = 10;

export function TiltPreview() {
  const map = useContext(PreviewMap);
  const [tilted, setTilted] = useState(false);
  useEffect(() => {
    if (!map) return;
    const read = () => setTilted(map.getPitch() > FLAT);
    read();
    map.on("pitch", read);
    return () => {
      map.off("pitch", read);
    };
  }, [map]);
  if (!map) return null;
  return (
    <Button
      onClick={() => {
        map.easeTo({ pitch: tilted ? 0 : TILT });
        // On a narrow window the preview is above the form, and may be out of view.
        map.getContainer().scrollIntoView({ block: "nearest", behavior: "smooth" });
      }}
    >
      {tilted ? (
        <LuSquare className="size-4" aria-hidden />
      ) : (
        <LuBox className="size-4" aria-hidden />
      )}
      {tilted ? "Flatten the preview" : "Tilt the preview"}
    </Button>
  );
}
