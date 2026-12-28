import { describe, expect, it } from "vitest";
import { landing, nudge } from "./dropPlace.ts";

const MAP = { left: 100, top: 50, right: 1100, bottom: 650 };
/** A panel of 200 × 100 with its corner there, held in its middle. */
const drop = (left: number, top: number) =>
  landing({ left, top, right: left + 200, bottom: top + 100 }, MAP, { x: left + 100, y: top + 50 });

describe("where a panel lands", () => {
  it("goes to the nearest of nine places, with its distance from the edges", () => {
    expect(drop(122, 71)).toEqual({ place: "top-left", offset: [20, 20] });
    expect(drop(870, 500)).toEqual({ place: "bottom-right", offset: [30, 50] });
    expect(drop(110, 300)).toEqual({ place: "left", offset: [10, 10] });
    expect(drop(510, 90)).toEqual({ place: "top", offset: [10, 40] });
    expect(drop(500, 300)).toEqual({ place: "center", offset: [10, 10] });
  });

  it("keeps a panel that hangs over the edge on the map", () => {
    expect(drop(60, 20)).toEqual({ place: "top-left", offset: [0, 0] });
  });

  it("docks where the pointer is at the edge itself", () => {
    const box = { left: 0, top: 200, right: 200, bottom: 300 };
    expect(landing(box, MAP, { x: 105, y: 250 })).toEqual({ place: "dock-left" });
    expect(landing(box, MAP, { x: 1095, y: 250 })).toEqual({ place: "dock-right" });
    expect(landing(box, MAP, { x: 500, y: 52 })).toEqual({ place: "dock-top" });
    expect(landing(box, MAP, { x: 500, y: 645 })).toEqual({ place: "dock-bottom" });
  });
});

describe("a step with an arrow key", () => {
  /** A panel of 200 × 100 with its corner there. */
  const box = (left: number, top: number) => ({ left, top, right: left + 200, bottom: top + 100 });
  const step = (x: number, y: number) => ({ x, y });

  it("goes to or from the edges it stands at, and no further than the map", () => {
    const at = { place: "bottom-right", offset: [30, 50] } as const;
    const from = { ...at, offset: [...at.offset] as [number, number] };
    expect(nudge(from, step(1, 0), box(870, 500), MAP)).toEqual({ ...at, offset: [29, 50] });
    expect(nudge(from, step(0, -10), box(870, 500), MAP)).toEqual({ ...at, offset: [30, 60] });
    const corner = { place: "top-left" as const, offset: [4, 0] as [number, number] };
    expect(nudge(corner, step(-10, 0), box(104, 50), MAP)?.offset).toEqual([0, 0]);
  });

  it("stands at the other edge past the middle, where it was", () => {
    // Its middle is at the map's; one more step, and it is 399 from the right.
    const from = { place: "top-left" as const, offset: [400, 20] as [number, number] };
    expect(nudge(from, step(1, 0), box(500, 70), MAP)).toEqual({
      place: "top-right",
      offset: [399, 20],
    });
  });

  it("leaves the middle for the edge it goes to", () => {
    const from = { place: "top" as const, offset: [10, 20] as [number, number] };
    expect(nudge(from, step(-10, 0), box(500, 70), MAP)).toEqual({
      place: "top-left",
      offset: [390, 20],
    });
  });

  it("crosses a map so wide that no distance reaches its middle", () => {
    const wide = { ...MAP, right: 2100 };
    const from = { place: "top-left" as const, offset: [600, 20] as [number, number] };
    const middle = nudge(from, step(1, 0), box(700, 70), wide);
    expect(middle).toEqual({ place: "top", offset: [600, 20] });
    expect(nudge({ place: "top", offset: [600, 20] }, step(1, 0), box(1000, 70), wide)).toEqual({
      place: "top-right",
      offset: [600, 20],
    });
  });

  it("leaves a docked panel where it is", () => {
    const from = { place: "dock-left" as const, offset: [10, 10] as [number, number] };
    expect(nudge(from, step(1, 0), box(100, 50), MAP)).toBeNull();
  });
});
