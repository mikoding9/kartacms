import { describe, expect, it } from "vitest";
import { attributionText, pngFileName } from "./exportPng.ts";

describe("Download PNG (D-136)", () => {
  it("names the file after the map", () => {
    expect(pngFileName("city-parks")).toBe("city-parks.png");
    expect(pngFileName("Parks & Rivers, 2026!")).toBe("parks-rivers-2026.png");
    expect(pngFileName("—")).toBe("map.png");
  });

  it("reads the attribution as plain text", () => {
    const container = document.createElement("div");
    container.innerHTML =
      '<div class="maplibregl-ctrl-attrib-inner"><a href="#">© OpenStreetMap</a>\n  contributors | Parks</div>';
    expect(attributionText(container)).toBe("© OpenStreetMap contributors | Parks");
    expect(attributionText(document.createElement("div"))).toBe("");
  });
});
