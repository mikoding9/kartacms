/**
 * The map someone is working on, for this browser tab until they sign out (D-267): the
 * sidebar's Maps leads back to it, and its editor opens as it was left.
 */
import type { CameraOptions, Map as MapLibreMap } from "maplibre-gl";
import { useEffect, useState } from "react";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

type Camera = Required<Pick<CameraOptions, "zoom" | "bearing" | "pitch">> & {
  center: [number, number];
};

interface LastMap {
  userId: string;
  mapId: string;
  /** Where its canvas looked last. */
  camera?: Camera;
  /** The draft as this tab kept it last: going on with that one needs no question. */
  draft?: { id: string; version: number };
}

export const useLastMap = create<{ last: LastMap | null }>()(
  persist(() => ({ last: null as LastMap | null }), {
    name: "karta.lastMap",
    storage: createJSONStorage(() => sessionStorage),
  }),
);

export function forgetLastMap(): void {
  useLastMap.setState({ last: null });
}

/** Only while it is still the map worked on: a request can end after its editor closed. */
export function noteOnMap(mapId: string, change: Pick<LastMap, "camera" | "draft">): void {
  const { last } = useLastMap.getState();
  if (last?.mapId === mapId) useLastMap.setState({ last: { ...last, ...change } });
}

/** Where the sidebar's Maps leads. On the pages of Maps it is always the list. */
export function useMapsHref(userId: string, path: string): string {
  const mapId = useLastMap(({ last }) => (last?.userId === userId ? last.mapId : null));
  const onMaps = path === "/maps" || path.startsWith("/maps/");
  return mapId && !onMaps ? `/maps/${encodeURIComponent(mapId)}` : "/maps";
}

/** Remembers the open map, and shows the part of it that was on the canvas last. */
export function useRememberedMap(mapId: string, userId: string, map: MapLibreMap | null): void {
  const [before] = useState(() => {
    const { last } = useLastMap.getState();
    return last?.mapId === mapId && last.userId === userId ? last : null;
  });
  useEffect(() => {
    const { last } = useLastMap.getState();
    if (last?.mapId !== mapId || last.userId !== userId) {
      useLastMap.setState({ last: { userId, mapId } });
    }
  }, [mapId, userId]);
  useEffect(() => {
    if (!map) return;
    if (before?.camera) map.jumpTo(before.camera);
    const note = () => {
      const { lng, lat } = map.getCenter();
      noteOnMap(mapId, {
        camera: {
          center: [lng, lat],
          zoom: map.getZoom(),
          bearing: map.getBearing(),
          pitch: map.getPitch(),
        },
      });
    };
    map.on("moveend", note);
    return () => {
      map.off("moveend", note);
    };
  }, [map, mapId, before]);
}
