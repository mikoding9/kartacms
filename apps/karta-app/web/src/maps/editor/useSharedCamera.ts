/** "Preview follows my view" (D-207): tells open previews where the editor's map looks. */
import type { Map as MapLibreMap } from "maplibre-gl";
import { useEffect } from "react";
import { api } from "../../api/client.ts";
import { viewFromCamera } from "../draft.ts";

const EVERY_MS = 400;

/** `draftId` null: nothing is shared. */
export function useSharedCamera(map: MapLibreMap | null, draftId: string | null): void {
  useEffect(() => {
    if (!map || !draftId) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const send = () => {
      timer = undefined;
      const { lng, lat } = map.getCenter();
      const view = viewFromCamera({
        lng,
        lat,
        zoom: map.getZoom(),
        bearing: map.getBearing(),
        pitch: map.getPitch(),
      });
      // One that is lost is made good by the next.
      api(`/api/map-drafts/${draftId}/camera`, { method: "POST", body: { view } }).catch(() => {});
    };
    const onMove = () => {
      timer ??= setTimeout(send, EVERY_MS);
    };
    send();
    map.on("move", onMove);
    return () => {
      clearTimeout(timer);
      map.off("move", onMove);
    };
  }, [map, draftId]);
}
