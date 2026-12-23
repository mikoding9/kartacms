import { describe, expect, it } from "vitest";
import { countUrl, formatCell, formatNumber, itemsUrl } from "./items.ts";

describe("Data tab helpers (D-153)", () => {
  it("shortens long decimals and keeps the full value", () => {
    expect(formatNumber(0.992156862745098)).toEqual({
      text: "0.992157",
      full: "0.992156862745098",
    });
    expect(formatNumber(1389.5)).toEqual({ text: "1389.5" });
    expect(formatNumber(12345678901)).toEqual({ text: "12345678901" });
    // A value too small for six decimals keeps all of them.
    expect(formatNumber(0.0000001234)).toEqual({ text: "1.234e-7" });
    expect(formatCell(0.5)).toEqual({ text: "0.5" });
  });

  it("puts the map's box in the rows and count URLs, rounded", () => {
    const box: [number, number, number, number] = [13.123456789, 52, 13.5, 52.5];
    expect(itemsUrl("l1", {}, null, box)).toBe(
      "/api/layers/l1/items?limit=50&bbox=13.12346%2C52%2C13.5%2C52.5",
    );
    expect(countUrl("l1", { name: { op: "eq", value: "x" } }, box)).toBe(
      "/api/layers/l1/items/count?eq.name=x&bbox=13.12346%2C52%2C13.5%2C52.5",
    );
    expect(countUrl("l1", {})).toBe("/api/layers/l1/items/count");
  });
});
