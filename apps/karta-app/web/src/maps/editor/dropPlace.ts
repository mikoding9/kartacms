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

/** The place at these edges: -1 for left or top, 1 for right or bottom, 0 for the middle. */
function placeAt(across: number, down: number): PanelPlace {
  const column = across < 0 ? "left" : across > 0 ? "right" : "";
  const row = down < 0 ? "top" : down > 0 ? "bottom" : "";
  return ([row, column].filter(Boolean).join("-") || "center") as PanelPlace;
}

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
  return { place: placeAt(across, down), offset: [snap(x), snap(y)] };
}

/** One axis of a step: the edge it stands at (-1, 1, or 0 for the middle) and how far from it. */
function stepAxis(
  edge: number,
  offset: number,
  by: number,
  [from, to]: [number, number],
  [start, end]: [number, number],
): [number, number] {
  const toEdge = (side: number) => Math.round(side < 0 ? from + by - start : end - to - by);
  const at = (side: number, distance: number): [number, number] =>
    distance > MAX_OFFSET ? [0, offset] : [side, Math.max(0, distance)];
  // Out of the middle, it stands at the edge it goes to.
  if (edge === 0) return [Math.sign(by), Math.min(MAX_OFFSET, Math.max(0, toEdge(Math.sign(by))))];
  const middle = (from + to) / 2 + by - (start + end) / 2;
  // Past the middle, the other edge is the nearer one.
  if (Math.sign(by) !== edge && Math.sign(middle) === -edge) return at(-edge, toEdge(-edge));
  return at(edge, offset - edge * by);
}

/** Where a panel goes with an arrow key; null for a docked one, which fills its edge. */
export function nudge(
  { place, offset }: { place: PanelPlace; offset: readonly [number, number] },
  by: { x: number; y: number },
  box: Box,
  map: Box,
): Landing | null {
  if (place.startsWith("dock-")) return null;
  let across = place.endsWith("left") ? -1 : place.endsWith("right") ? 1 : 0;
  let down = place.startsWith("top") ? -1 : place.startsWith("bottom") ? 1 : 0;
  let [x, y] = offset;
  if (by.x !== 0) {
    [across, x] = stepAxis(across, x, by.x, [box.left, box.right], [map.left, map.right]);
  }
  if (by.y !== 0) {
    [down, y] = stepAxis(down, y, by.y, [box.top, box.bottom], [map.top, map.bottom]);
  }
  return { place: placeAt(across, down), offset: [x, y] };
}
