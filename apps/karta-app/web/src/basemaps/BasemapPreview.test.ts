import { expect, it, vi } from "vitest";
import { previewStyle } from "./BasemapPreview.tsx";

vi.mock("maplibre-gl", () => ({ setWorkerUrl: vi.fn() }));

it("draws raster tiles as the server does, rows from the south included", () => {
  expect(previewStyle({ type: "vector_style", url: "https://a.example/s.json" })).toBe(
    "https://a.example/s.json",
  );
  expect(
    previewStyle({ type: "raster_tiles", url: "https://a.example/{z}/{x}/{-y}.png" }),
  ).toMatchObject({
    sources: {
      basemap: { tiles: ["https://a.example/{z}/{x}/{y}.png"], tileSize: 256, scheme: "tms" },
    },
  });
});
