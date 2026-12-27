import { render, screen } from "@testing-library/react";
import type { Map as MapLibreMap } from "maplibre-gl";
import { expect, it } from "vitest";
import { MapReadout, scaleOf } from "./MapReadout.tsx";

it("says the scale at a zoom and latitude", () => {
  // The usual table is for 256 px tiles, one zoom higher: 1:295,828,764 at zoom 1.
  expect(scaleOf(0, 0)).toBe(300_000_000);
  expect(scaleOf(14, 60)).toBe(scaleOf(15, 0));
});

it("says the zoom and the scale, and on a preview nothing else, at any width", () => {
  const handlers = new Map<string, (event: unknown) => void>();
  const map = {
    getZoom: () => 5.34,
    getCenter: () => ({ lat: 0 }),
    on: (name: string, handler: (event: unknown) => void) => handlers.set(name, handler),
    off: () => {},
  } as unknown as MapLibreMap;
  const { rerender } = render(<MapReadout map={map} />);
  const text = `Zoom 5.3 · 1:${scaleOf(5.34, 0).toLocaleString("en")}`;
  expect(screen.getByText(text)).toHaveClass("max-md:hidden");
  rerender(<MapReadout map={map} small />);
  expect(screen.getByText(text)).not.toHaveClass("max-md:hidden");
});
