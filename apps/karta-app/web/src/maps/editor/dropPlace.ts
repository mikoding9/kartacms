/** Where a panel lands when it is dropped on the page (D-203). Pure, in pixels. */
import type { PanelPlace } from "@karta/job-types/map-page";

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface Landing {
  place: PanelPlace;
  offset?: [number, number] | undefined;
}

/** This near to the map's edge, the pointer docks the panel there. */
const DOCK = 14;
const STEP = 5;
const MAX_OFFSET = 600;

const snap = (value: number) => Math.min(MAX_OFFSET, Math.max(0, Math.round(value / STEP) * STEP));

/** The place nearest to the dropped box, and its distance from the edges there. */
export function landing(box: Box, map: Box, pointer: { x: number; y: number }): Landing {
  if (pointer.x - map.left < DOCK) return { place: "dock-left" };
  if (map.right - pointer.x < DOCK) return { place: "dock-right" };
  if (pointer.y - map.top < DOCK) return { place: "dock-top" };
  if (map.bottom - pointer.y < DOCK) return { place: "dock-bottom" };
  /** -1, 0 or 1: the edge its nearer side is at, or neither when its middle is in the middle. */
  const side = (from: number, to: number, start: number, end: number) => {
    const off = (from + to) / 2 - (start + end) / 2;
    return Math.abs(off) < (end - start) / 10 ? 0 : Math.sign(off);
  };
  const across = side(box.left, box.right, map.left, map.right);
  const down = side(box.top, box.bottom, map.top, map.bottom);
  const x = across < 0 ? box.left - map.left : across > 0 ? map.right - box.right : 10;
  const y = down < 0 ? box.top - map.top : down > 0 ? map.bottom - box.bottom : 10;
  const column = across < 0 ? "left" : across > 0 ? "right" : "";
  const row = down < 0 ? "top" : down > 0 ? "bottom" : "";
  return {
    place: ([row, column].filter(Boolean).join("-") || "center") as PanelPlace,
    offset: [snap(x), snap(y)],
  };
}
