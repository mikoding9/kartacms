/**
 * Undo and redo with the real terra-draw (D-181); only its map adapter is
 * faked, so that clicks and drags can be made: one degree is ten pixels.
 */

import type { Map as MapLibreMap } from "maplibre-gl";
import type { TerraDrawExtend } from "terra-draw";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Geometry } from "../api/types.ts";
import { type Editor, type EditorState, startEditor } from "./editing.ts";

const fake = vi.hoisted(() => ({ callbacks: null as unknown }));

vi.mock("terra-draw-maplibre-gl-adapter", () => ({
  TerraDrawMapLibreGLAdapter: class {
    element = document.createElement("div");
    project = (lng: number, lat: number) => ({ x: lng * 10, y: -lat * 10 });
    unproject = (x: number, y: number) => ({ lng: x / 10, lat: -y / 10 });
    setCursor() {}
    setDoubleClickToZoom() {}
    getLngLatFromEvent = () => null;
    getMapEventElement = () => this.element;
    getCoordinatePrecision = () => 9;
    register(callbacks: { onReady?: () => void }) {
      fake.callbacks = callbacks;
      callbacks.onReady?.();
    }
    unregister() {}
    render() {}
    clear() {
      on().onClear();
    }
  },
}));

const event = (lng: number, lat: number) => ({
  lng,
  lat,
  containerX: lng * 10,
  containerY: -lat * 10,
  button: "left" as const,
  heldKeys: [],
  isContextMenu: false,
});
const on = () => fake.callbacks as Parameters<TerraDrawExtend.TerraDrawBaseAdapter["register"]>[0];
function click(lng: number, lat: number) {
  on().onMouseMove({ ...event(lng, lat), button: "neither" });
  on().onClick(event(lng, lat));
}
function drag(from: [number, number], to: [number, number]) {
  on().onMouseMove({ ...event(...from), button: "neither" });
  on().onDragStart(event(...from), () => {});
  on().onDrag(event(...to), () => {});
  on().onDragEnd(event(...to), () => {});
}

const line = (...coordinates: number[][]): Geometry => ({ type: "LineString", coordinates });
const point = (x: number, y: number): Geometry => ({ type: "Point", coordinates: [x, y] });
const square: Geometry = {
  type: "Polygon",
  coordinates: [
    [
      [0, 0],
      [20, 0],
      [20, 20],
      [0, 20],
      [0, 0],
    ],
  ],
};

let editor: Editor;
let state: EditorState;
const onChange = vi.fn<(geometry: Geometry | null, changed: boolean) => void>();

async function start(geometryType: string, geometry: Geometry | null) {
  editor = await startEditor({} as MapLibreMap, {
    geometryType,
    onChange,
    onState: (next) => {
      state = next;
    },
  });
  expect(editor.load(geometry)).toBe(true);
}

beforeEach(() => onChange.mockClear());

describe("undo and redo", () => {
  it("has nothing to undo in a geometry just loaded", async () => {
    await start("Polygon", square);
    expect(state).toMatchObject({ canUndo: false, canRedo: false });
    expect(editor.undo()).toBe(false);
    expect(editor.redo()).toBe(false);
    expect(editor.geometry()).toEqual(square);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("goes point by point while a line is drawn, back to none and forward again", async () => {
    await start("LineString", null);
    editor.setMode("linestring");
    click(1, 1);
    click(10, 1);
    click(10, 10);
    expect(state).toMatchObject({ canUndo: true, canRedo: false });
    for (let i = 0; i < 3; i++) expect(editor.undo()).toBe(true);
    expect(state).toMatchObject({ mode: "linestring", canUndo: false, canRedo: true });
    expect(editor.undo()).toBe(false);
    for (let i = 0; i < 3; i++) expect(editor.redo()).toBe(true);
    expect(state).toMatchObject({ canUndo: true, canRedo: false });
    // Undone, then drawn on: the last point is another one.
    editor.undo();
    click(1, 10);
    expect(state.canRedo).toBe(false);
    click(1, 10);
    expect(editor.geometry()).toEqual(line([1, 1], [10, 1], [1, 10]));
    expect(state.mode).toBe("select");
  });

  it("takes a finished drawing away and brings it back, selected", async () => {
    await start("Polygon", null);
    editor.setMode("polygon");
    click(1, 1);
    click(10, 1);
    click(10, 10);
    click(1, 1);
    const drawn = editor.geometry();
    expect(drawn?.type).toBe("Polygon");
    expect(onChange).toHaveBeenLastCalledWith(drawn, true);
    expect(editor.undo()).toBe(true);
    expect(editor.geometry()).toBeNull();
    expect(onChange).toHaveBeenLastCalledWith(null, false);
    expect(state).toMatchObject({ selected: false, canUndo: false, canRedo: true });
    expect(editor.redo()).toBe(true);
    expect(editor.geometry()).toEqual(drawn);
    expect(state).toMatchObject({ mode: "select", selected: true, canUndo: true, canRedo: false });
    expect(onChange).toHaveBeenLastCalledWith(drawn, true);
  });

  it("undoes a dragged vertex, and the shape can be dragged again", async () => {
    await start("Polygon", square);
    click(10, 10);
    expect(state.selected).toBe(true);
    drag([20, 20], [30, 30]);
    const moved = editor.geometry();
    expect(moved).not.toEqual(square);
    drag([0, 20], [0, 40]);
    const twice = editor.geometry();
    expect(editor.undo()).toBe(true);
    expect(editor.geometry()).toEqual(moved);
    expect(editor.undo()).toBe(true);
    expect(editor.geometry()).toEqual(square);
    expect(onChange).toHaveBeenLastCalledWith(square, false);
    expect(state).toMatchObject({ selected: true, canUndo: false, canRedo: true });
    expect(editor.redo()).toBe(true);
    expect(editor.redo()).toBe(true);
    expect(editor.geometry()).toEqual(twice);
    editor.undo();
    editor.undo();
    drag([20, 20], [30, 30]);
    expect(editor.geometry()).toEqual(moved);
    expect(state.canRedo).toBe(false);
  });

  it("brings a removed shape back", async () => {
    await start("Polygon", square);
    click(10, 10);
    expect(editor.removeSelected()).toBe(true);
    expect(onChange).toHaveBeenLastCalledWith(null, true);
    expect(editor.undo()).toBe(true);
    expect(editor.geometry()).toEqual(square);
    expect(onChange).toHaveBeenLastCalledWith(square, false);
    expect(editor.redo()).toBe(true);
    expect(editor.geometry()).toBeNull();
  });

  it("undoes in one step a drawing that replaced the old shape", async () => {
    await start("Point", point(1, 1));
    editor.setMode("point");
    click(30, 30);
    expect(editor.geometry()).toEqual(point(30, 30));
    const calls = onChange.mock.calls.length;
    expect(editor.undo()).toBe(true);
    expect(editor.geometry()).toEqual(point(1, 1));
    expect(onChange.mock.calls.slice(calls)).toEqual([[point(1, 1), false]]);
    expect(state).toMatchObject({ canUndo: false, canRedo: true });
    expect(editor.redo()).toBe(true);
    expect(editor.geometry()).toEqual(point(30, 30));
    expect(state).toMatchObject({ canUndo: true, canRedo: false });
  });

  it("undoes part by part on a layer of many", async () => {
    await start("MultiPoint", point(1, 1));
    editor.setMode("point");
    click(30, 30);
    click(60, 30);
    editor.undo();
    expect(editor.geometry()).toEqual({
      type: "MultiPoint",
      coordinates: [
        [1, 1],
        [30, 30],
      ],
    });
    editor.undo();
    expect(editor.geometry()).toEqual(point(1, 1));
    expect(editor.undo()).toBe(false);
  });

  it.each(["MultiPolygon", "Polygon"])(
    "redoes in the reverse order of the undos, across drawings (%s)",
    async (type) => {
      await start(type, null);
      const corner = (x: number) => {
        click(x, 1);
        click(x + 9, 1);
        click(x + 9, 10);
      };
      editor.setMode("polygon");
      corner(1);
      click(1, 1);
      const first = editor.geometry();
      // Reshaped, so that undo puts back a shape that was selected.
      drag([10, 10], [12, 12]);
      const reshaped = editor.geometry();
      drag([12, 12], [14, 14]);
      const again = editor.geometry();
      expect(new Set([first, reshaped, again].map((g) => JSON.stringify(g))).size).toBe(3);

      editor.setMode("polygon");
      corner(40);
      for (let i = 0; i < 3; i++) expect(editor.undo()).toBe(true);
      expect(editor.geometry()).toEqual(again);
      for (const left of [reshaped, first, null]) {
        expect(editor.undo()).toBe(true);
        expect(editor.geometry()).toEqual(left);
      }
      expect(state).toMatchObject({ canUndo: false, canRedo: true });

      for (const back of [first, reshaped, again, again, again, again]) {
        expect(editor.redo()).toBe(true);
        expect(editor.geometry()).toEqual(back);
      }
      expect(state).toMatchObject({ mode: "polygon", canUndo: true, canRedo: false });
      // The points are really back: closing the shape finishes it.
      click(40, 1);
      const both = editor.geometry() as { type: string; coordinates: unknown[] };
      expect(both.type).toBe(type);
      if (type === "MultiPolygon") expect(both.coordinates).toHaveLength(2);
      expect(state).toMatchObject({ mode: "select", selected: true });
    },
  );

  it("redoes the points first when they were undone last", async () => {
    await start("MultiPolygon", null);
    for (const x of [1, 40]) {
      editor.setMode("polygon");
      click(x, 1);
      click(x + 9, 1);
      click(x + 9, 10);
      click(x, 1);
    }
    editor.setMode("polygon");
    click(80, 1);
    click(89, 1);
    editor.undo();
    editor.undo();
    editor.undo(); // the second shape
    // Drawing goes on, and is undone again.
    editor.redo();
    editor.redo();
    editor.undo();
    editor.redo();
    editor.redo();
    expect(state).toMatchObject({ mode: "polygon", canRedo: false });
    expect((editor.geometry() as { coordinates: unknown[] }).coordinates).toHaveLength(2);
  });

  it("starts afresh with another geometry", async () => {
    await start("Point", point(1, 1));
    editor.setMode("point");
    click(30, 30);
    editor.load(point(5, 5));
    expect(state).toMatchObject({ canUndo: false, canRedo: false });
    expect(editor.undo()).toBe(false);
    expect(editor.geometry()).toEqual(point(5, 5));
  });
});
