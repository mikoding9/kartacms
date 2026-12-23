import { act, renderHook } from "@testing-library/react";
import type { Map as MapLibreMap } from "maplibre-gl";
import { expect, it, vi } from "vitest";
import { useMapImages } from "./useMapImages.ts";

it("gives a new function once a missing image has arrived", () => {
  const images: Record<string, unknown> = {};
  const idle = new Set<() => void>();
  const map = {
    getImage: (name: string) => images[name],
    on: (_type: string, handler: () => void) => idle.add(handler),
    off: vi.fn((_type: string, handler: () => void) => idle.delete(handler)),
  } as unknown as MapLibreMap;
  const { result, rerender, unmount } = renderHook(({ map }) => useMapImages(map), {
    initialProps: { map: null as MapLibreMap | null },
  });
  expect(result.current("karta-set:pin")).toBeUndefined();
  rerender({ map });
  const first = result.current;
  expect(first("karta-set:pin")).toBeUndefined();
  const fire = () => act(() => idle.forEach((handler) => void handler()));
  fire();
  expect(result.current).toBe(first);
  images["karta-set:pin"] = { data: {} };
  fire();
  expect(result.current).not.toBe(first);
  expect(result.current("karta-set:pin")).toBe(images["karta-set:pin"]);
  unmount();
  expect(idle.size).toBe(0);
});
