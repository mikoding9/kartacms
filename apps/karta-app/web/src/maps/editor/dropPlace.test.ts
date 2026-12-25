import { describe, expect, it } from "vitest";
import { landing } from "./dropPlace.ts";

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
