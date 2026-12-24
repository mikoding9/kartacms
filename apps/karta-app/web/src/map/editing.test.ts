import type { Map as MapLibreMap } from "maplibre-gl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Geometry } from "../api/types.ts";
import {
  drawModes,
  drawnParts,
  fromParts,
  geometryBBox,
  geometryFamily,
  isMultiType,
  startEditor,
  toParts,
} from "./editing.ts";

interface FakeFeature {
  id: string;
  type: "Feature";
  geometry: { type: string; coordinates: unknown };
  properties: Record<string, unknown>;
}
type Listener = (...args: unknown[]) => void;

const fake = vi.hoisted(() => ({
  draws: [] as unknown[],
  adapters: [] as { map: unknown; prefixId?: string }[],
  modes: [] as { name: string; options: Record<string, unknown> }[],
}));

vi.mock("terra-draw", () => {
  let nextId = 0;
  class FakeDraw {
    features = new Map<string, FakeFeature>();
    listeners = new Map<string, Listener[]>();
    mode = "static";
    started = false;
    constructor() {
      fake.draws.push(this);
    }
    start() {
      this.started = true;
    }
    stop() {
      this.started = false;
    }
    // Undo itself is tested with the real terra-draw (undoRedo.test.ts).
    canUndo() {
      return false;
    }
    canRedo() {
      return false;
    }
    clearUndoRedoHistory() {}
    setMode(mode: string) {
      this.mode = mode;
    }
    getMode() {
      return this.mode;
    }
    getSnapshot() {
      return [...this.features.values()].map((feature) => structuredClone(feature));
    }
    getFeatureId() {
      nextId += 1;
      return `f${nextId}`;
    }
    clear() {
      this.features.clear();
    }
    addFeatures(features: FakeFeature[]) {
      return features.map((feature) => {
        const flat = JSON.stringify(feature.geometry.coordinates);
        // Like terra-draw: no 3D coordinates.
        const valid = !/\[-?[\d.]+,-?[\d.]+,-?[\d.]+\]/.test(flat);
        if (valid) this.features.set(feature.id, feature);
        return { id: feature.id, valid };
      });
    }
    removeFeatures(ids: string[]) {
      for (const id of ids) this.features.delete(id);
      this.emit("change", ids, "delete");
    }
    hasFeature(id: string) {
      return this.features.has(id);
    }
    selectFeature(id: string) {
      this.emit("select", id);
    }
    deselectFeature(id: string) {
      this.emit("deselect", id);
    }
    on(event: string, listener: Listener) {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    }
    emit(event: string, ...args: unknown[]) {
      for (const listener of this.listeners.get(event) ?? []) listener(...args);
    }
  }
  const mode = (name: string) =>
    class {
      constructor(options: Record<string, unknown>) {
        fake.modes.push({ name, options });
      }
    };
  return {
    TerraDraw: FakeDraw,
    TerraDrawModeUndoRedo: class {
      redoSize() {
        return 0;
      }
    },
    TerraDrawSessionUndoRedo: class {},
    TerraDrawSelectMode: mode("select"),
    TerraDrawPointMode: mode("point"),
    TerraDrawLineStringMode: mode("linestring"),
    TerraDrawPolygonMode: mode("polygon"),
  };
});

vi.mock("terra-draw-maplibre-gl-adapter", () => ({
  TerraDrawMapLibreGLAdapter: class {
    constructor(config: { map: unknown; prefixId?: string }) {
      fake.adapters.push(config);
    }
  },
}));

interface FakeDrawT {
  features: Map<string, FakeFeature>;
  mode: string;
  started: boolean;
  emit: (event: string, ...args: unknown[]) => void;
}

const square = [
  [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 0],
  ],
];

beforeEach(() => {
  fake.draws.length = 0;
  fake.adapters.length = 0;
  fake.modes.length = 0;
});

describe("geometry families", () => {
  it("reads the layer's geometry type", () => {
    expect(geometryFamily("Point")).toBe("point");
    expect(geometryFamily("MULTIPOINT")).toBe("point");
    expect(geometryFamily("MultiLineString")).toBe("line");
    expect(geometryFamily("POLYGON Z")).toBe("polygon");
    expect(geometryFamily("MultiPolygonZ")).toBe("polygon");
    expect(geometryFamily("Geometry")).toBe("any");
    expect(geometryFamily("raster")).toBeNull();
    expect(geometryFamily(null)).toBeNull();
    expect(isMultiType("MultiPolygon")).toBe(true);
    expect(isMultiType("Polygon")).toBe(false);
    expect(isMultiType("Geometry")).toBe(false);
  });

  it("offers drawing tools by family", () => {
    expect(drawModes("point")).toEqual(["point"]);
    expect(drawModes("line")).toEqual(["linestring"]);
    expect(drawModes("polygon")).toEqual(["polygon"]);
    expect(drawModes("any")).toEqual(["point", "linestring", "polygon"]);
    expect(drawModes(null)).toEqual([]);
  });
});

describe("parts", () => {
  it("splits multi-geometries and joins them again", () => {
    const multi: Geometry = { type: "MultiPolygon", coordinates: [square, square] };
    const parts = toParts(multi);
    expect(parts).toHaveLength(2);
    expect(parts?.[0]).toEqual({
      mode: "polygon",
      geometry: { type: "Polygon", coordinates: square },
    });
    expect(fromParts(parts?.map((part) => part.geometry) ?? [])).toEqual(multi);
  });

  it("sends one part as a single geometry, none as null, mixed as a collection", () => {
    const point = { type: "Point" as const, coordinates: [1, 2] };
    const line = {
      type: "LineString" as const,
      coordinates: [
        [0, 0],
        [1, 1],
      ],
    };
    expect(fromParts([point])).toEqual(point);
    expect(fromParts([])).toBeNull();
    expect(fromParts([point, line])).toEqual({
      type: "GeometryCollection",
      geometries: [point, line],
    });
    expect(toParts(null)).toEqual([]);
    expect(
      toParts({
        type: "GeometryCollection",
        geometries: [{ type: "GeometryCollection", geometries: [] }],
      }),
    ).toBeNull();
  });

  it("computes a bounding box", () => {
    expect(geometryBBox({ type: "MultiPolygon", coordinates: [square] })).toEqual([0, 0, 1, 1]);
    expect(geometryBBox({ type: "Point", coordinates: [3, 4] })).toEqual([3, 4, 3, 4]);
    expect(geometryBBox(null)).toBeNull();
  });

  it("leaves terra-draw's guide features out", () => {
    const shape = { type: "Polygon", coordinates: square };
    const parts = drawnParts([
      { geometry: shape, properties: { mode: "polygon" } },
      {
        geometry: { type: "Point", coordinates: [0, 0] },
        properties: { mode: "select", selectionPoint: true },
      },
      {
        geometry: { type: "Point", coordinates: [0, 0] },
        properties: { mode: "polygon", midPoint: true },
      },
      { geometry: shape, properties: { mode: "polygon", currentlyDrawing: true } },
    ]);
    expect(parts).toEqual([shape]);
  });
});

describe("startEditor", () => {
  const map = {} as MapLibreMap;

  it("starts terra-draw on the map with reshaping flags, and loads the parts", async () => {
    const onChange = vi.fn();
    const editor = await startEditor(map, { geometryType: "MultiPolygon", onChange });
    const draw = fake.draws[0] as FakeDrawT;
    expect(fake.adapters[0]?.map).toBe(map);
    expect(draw.started).toBe(true);
    const select = fake.modes.find((mode) => mode.name === "select");
    expect(select?.options.flags).toMatchObject({
      polygon: {
        feature: { draggable: true, coordinates: { draggable: true, midpoints: true } },
      },
      linestring: { feature: { coordinates: { midpoints: true } } },
      point: { feature: { draggable: true } },
    });

    expect(editor.load({ type: "MultiPolygon", coordinates: [square, square] })).toBe(true);
    expect(draw.features.size).toBe(2);
    expect(onChange).not.toHaveBeenCalled();
    expect(editor.geometry()).toEqual({ type: "MultiPolygon", coordinates: [square, square] });

    // A vertex dragged: the change is passed on once, and handles alone change nothing.
    const [first] = [...draw.features.values()] as [FakeFeature];
    first.geometry = {
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [2, 0],
          [1, 1],
          [0, 0],
        ],
      ],
    };
    draw.emit("change", [first.id], "update");
    draw.emit("change", ["handle"], "create");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]?.[0]).toMatchObject({ type: "MultiPolygon" });
  });

  it("refuses a geometry terra-draw cannot hold", async () => {
    const editor = await startEditor(map, { geometryType: "Point", onChange: vi.fn() });
    expect(editor.load({ type: "Point", coordinates: [1, 2, 3] })).toBe(false);
    expect(editor.geometry()).toBeNull();
  });

  it("keeps only the latest drawing on a single-geometry column", async () => {
    const onChange = vi.fn();
    const editor = await startEditor(map, { geometryType: "LineString", onChange });
    const draw = fake.draws[0] as FakeDrawT;
    editor.load({
      type: "LineString",
      coordinates: [
        [0, 0],
        [1, 1],
      ],
    });
    editor.setMode("linestring");
    const drawn: FakeFeature = {
      id: "new",
      type: "Feature",
      geometry: {
        type: "LineString",
        coordinates: [
          [5, 5],
          [6, 6],
        ],
      },
      properties: { mode: "linestring" },
    };
    draw.features.set("new", drawn);
    draw.emit("finish", "new", { action: "draw", mode: "linestring" });
    expect([...draw.features.keys()]).toEqual(["new"]);
    expect(draw.mode).toBe("select");
    expect(onChange).toHaveBeenLastCalledWith(drawn.geometry, true);
  });

  it("collects drawn parts on a multi column, and removes the selected one", async () => {
    const onChange = vi.fn();
    const onState = vi.fn();
    const editor = await startEditor(map, { geometryType: "MultiPoint", onChange, onState });
    const draw = fake.draws[0] as FakeDrawT;
    editor.load(null);
    editor.setMode("point");
    for (const [id, x] of [
      ["a", 1],
      ["b", 2],
    ] as const) {
      draw.features.set(id, {
        id,
        type: "Feature",
        geometry: { type: "Point", coordinates: [x, x] },
        properties: { mode: "point" },
      });
      draw.emit("finish", id, { action: "draw", mode: "point" });
    }
    expect(draw.mode).toBe("point");
    expect(onChange).toHaveBeenLastCalledWith(
      {
        type: "MultiPoint",
        coordinates: [
          [1, 1],
          [2, 2],
        ],
      },
      true,
    );

    expect(editor.removeSelected()).toBe(false);
    draw.emit("select", "a");
    expect(onState).toHaveBeenLastCalledWith({
      mode: "point",
      selected: true,
      canUndo: false,
      canRedo: false,
    });
    expect(editor.removeSelected()).toBe(true);
    expect(onChange).toHaveBeenLastCalledWith({ type: "Point", coordinates: [2, 2] }, true);
  });
});
