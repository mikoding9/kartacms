/** A button of the form that tilts the preview, where there is one to tilt (D-234). */
import type { Map as MapLibreMap } from "maplibre-gl";
import { createContext, useContext, useEffect, useState } from "react";
import { LuBox, LuSquare } from "react-icons/lu";
import { Button } from "../ui/index.tsx";

/** The preview's map; null where the form has none of its own beside it. */
export const PreviewMap = createContext<MapLibreMap | null>(null);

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
