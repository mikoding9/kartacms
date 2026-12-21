import { describe, expect, it, vi } from "vitest";

const addProtocol = vi.hoisted(() => vi.fn());
vi.mock("maplibre-gl", () => ({ addProtocol, setWorkerUrl: vi.fn() }));

describe("registerPmtilesProtocol", () => {
  it("registers pmtiles:// once, however many map modules load", async () => {
    // Every module that creates a MapLibre map registers it when it loads.
    await import("./LayerMap.tsx");
    await import("../maps/MapCanvas.tsx");
    await import("../permissions/AreaMap.tsx");
    await import("../viewer/ViewerApp.tsx");
    const { registerPmtilesProtocol } = await import("./pmtilesProtocol.ts");
    registerPmtilesProtocol();
    registerPmtilesProtocol();
    expect(addProtocol).toHaveBeenCalledTimes(1);
    expect(addProtocol).toHaveBeenCalledWith("pmtiles", expect.any(Function));
  });
});
