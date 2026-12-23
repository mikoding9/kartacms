import { describe, expect, it } from "vitest";
import { paint, todaysSeed } from "./AuthArt.tsx";

describe("AuthArt (D-148)", () => {
  it("paints the same picture for a seed and another for the next day", () => {
    const a = paint(20_000);
    expect(paint(20_000).light).toEqual(a.light);
    expect(paint(20_001).light).not.toEqual(a.light);
    expect(a.dabs.length).toBeGreaterThan(1000);
  });

  it("changes the seed once a day", () => {
    const day = 86_400_000;
    expect(todaysSeed(10 * day)).toBe(10);
    expect(todaysSeed(10 * day + day - 1)).toBe(10);
    expect(todaysSeed(11 * day)).toBe(11);
  });
});
