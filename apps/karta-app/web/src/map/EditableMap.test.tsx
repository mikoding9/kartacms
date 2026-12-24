import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Geometry } from "../api/types.ts";
import { EditableMap, type EditSession, historyKey } from "./EditableMap.tsx";
import type { Editor, EditorOptions } from "./editing.ts";

const fake = vi.hoisted(() => ({
  map: { id: "map" },
  starts: [] as { options: EditorOptions; editor: Editor }[],
  loadResult: true,
  layerMapProps: [] as Record<string, unknown>[],
}));

vi.mock("./LayerMap.tsx", () => ({
  LayerMap: (props: { onMapReady?: (map: unknown) => void; editing?: boolean }) => {
    fake.layerMapProps.push(props);
    const { onMapReady } = props;
    useEffect(() => {
      onMapReady?.(fake.map);
    }, [onMapReady]);
    return <div data-testid="layer-map">{props.editing ? "editing" : "viewing"}</div>;
  },
}));

vi.mock("./editing.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./editing.ts")>();
  return {
    ...actual,
    startEditor: vi.fn(async (_map: unknown, options: EditorOptions) => {
      let mode: string = "select";
      const editor = {
        setMode: vi.fn((next: string) => {
          mode = next;
          options.onState?.({
            mode: next as never,
            selected: false,
            canUndo: false,
            canRedo: false,
          });
        }),
        mode: () => mode as never,
        load: vi.fn(() => fake.loadResult),
        geometry: vi.fn(() => null),
        removeSelected: vi.fn(() => true),
        undo: vi.fn(() => true),
        redo: vi.fn(() => true),
        stop: vi.fn(),
      } satisfies Editor;
      fake.starts.push({ options, editor });
      return editor;
    }),
  };
});

const polygon: Geometry = {
  type: "Polygon",
  coordinates: [
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 0],
    ],
  ],
};

const session = (overrides: Partial<EditSession> = {}): EditSession => ({
  key: "item:1:e1:1",
  geometryType: "MultiPolygon",
  geometry: polygon,
  draw: false,
  onChange: vi.fn(),
  ...overrides,
});

beforeEach(() => {
  fake.starts.length = 0;
  fake.layerMapProps.length = 0;
  fake.loadResult = true;
});

describe("EditableMap", () => {
  it("is a plain preview without a session, and loads no drawing tools", () => {
    render(<EditableMap slug="parks" highlight={[0, 0, 1, 1]} session={null} />);
    expect(screen.getByTestId("layer-map")).toHaveTextContent("viewing");
    expect(screen.queryByRole("toolbar")).toBeNull();
    expect(fake.starts).toHaveLength(0);
    expect(fake.layerMapProps.at(-1)?.highlight).toEqual([0, 0, 1, 1]);
  });

  it("loads the feature's geometry for reshaping, with the layer's drawing tool", async () => {
    const onChange = vi.fn();
    render(<EditableMap slug="parks" session={session({ onChange })} />);
    const toolbar = await screen.findByRole("toolbar", { name: "Edit geometry" });
    await waitFor(() => expect(fake.starts).toHaveLength(1));
    const { editor, options } = fake.starts[0] as (typeof fake.starts)[number];
    expect(editor.load).toHaveBeenCalledWith(polygon);
    expect(editor.setMode).toHaveBeenLastCalledWith("select");
    expect(options.geometryType).toBe("MultiPolygon");
    expect(screen.getByTestId("layer-map")).toHaveTextContent("editing");
    // The highlight gives way to the drawing.
    expect(fake.layerMapProps.at(-1)?.highlight).toBeNull();

    expect(await screen.findByRole("button", { name: "Select and reshape" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByText(/Drag a vertex to move it/)).toBeInTheDocument();
    expect(toolbar).not.toHaveTextContent("Draw point");
    expect(screen.queryByRole("button", { name: "Draw line" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Draw polygon" }));
    expect(editor.setMode).toHaveBeenLastCalledWith("polygon");
    expect(screen.getByRole("button", { name: "Draw polygon" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByText(/Click the first corner or press Enter to finish/)).toBeInTheDocument();

    options.onChange(polygon, true);
    expect(onChange).toHaveBeenCalledWith(polygon, true);
  });

  it("offers every drawing tool on a generic layer and starts drawing a new feature", async () => {
    render(
      <EditableMap
        slug="things"
        session={session({ key: "new:1", geometryType: "Geometry", geometry: null, draw: true })}
      />,
    );
    await screen.findByRole("button", { name: "Draw point" });
    expect(screen.getByRole("button", { name: "Draw line" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Draw polygon" })).toBeInTheDocument();
    await waitFor(() => expect(fake.starts[0]?.editor.setMode).toHaveBeenLastCalledWith("point"));
  });

  it("says when a geometry cannot be reshaped", async () => {
    fake.loadResult = false;
    render(<EditableMap slug="parks" session={session()} />);
    expect(
      await screen.findByText(
        "This geometry cannot be reshaped here. Its attributes can still be changed.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Draw polygon" })).toBeDisabled();
  });

  describe("undo and redo (D-181)", () => {
    async function start() {
      const view = render(
        <>
          <input aria-label="Name" />
          <input type="checkbox" aria-label="Tick" />
          <div role="dialog">
            <button type="button">In a dialog</button>
          </div>
          <EditableMap slug="parks" session={session()} />
        </>,
      );
      await screen.findByText(/Drag a vertex/);
      const { editor, options } = fake.starts[0] as (typeof fake.starts)[number];
      return { view, editor, options };
    }
    /** Whether the browser's own undo was stopped. */
    const press = (target: Element, key: string, init = {}) =>
      !fireEvent.keyDown(target, { key, ctrlKey: true, ...init });

    it("has buttons, off while there is no step", async () => {
      const { editor, options } = await start();
      const undo = screen.getByRole("button", { name: "Undo" });
      const redo = screen.getByRole("button", { name: "Redo" });
      expect(undo).toBeDisabled();
      expect(redo).toBeDisabled();
      act(() =>
        options.onState?.({ mode: "select", selected: true, canUndo: true, canRedo: true }),
      );
      await userEvent.click(undo);
      expect(editor.undo).toHaveBeenCalledTimes(1);
      await userEvent.click(redo);
      expect(editor.redo).toHaveBeenCalledTimes(1);
    });

    it("hears the keys anywhere but in text and dialogs", async () => {
      const { view, editor } = await start();
      expect(press(document.body, "z")).toBe(true);
      expect(press(screen.getByLabelText("Tick"), "z")).toBe(true);
      expect(editor.undo).toHaveBeenCalledTimes(2);
      expect(press(document.body, "Z", { shiftKey: true })).toBe(true);
      expect(press(document.body, "y")).toBe(true);
      expect(editor.redo).toHaveBeenCalledTimes(2);

      expect(press(screen.getByLabelText("Name"), "z")).toBe(false);
      expect(press(screen.getByRole("button", { name: "In a dialog" }), "z")).toBe(false);
      // Nor in the middle of a drag.
      fireEvent.pointerDown(document.body, { buttons: 1 });
      fireEvent.pointerMove(document.body, { buttons: 1 });
      expect(press(document.body, "z")).toBe(false);
      fireEvent.pointerUp(document.body, { buttons: 0 });
      expect(editor.undo).toHaveBeenCalledTimes(2);

      // Nothing to undo: the key stays the browser's.
      vi.mocked(editor.undo).mockReturnValueOnce(false);
      expect(press(document.body, "z")).toBe(false);

      view.rerender(<EditableMap slug="parks" session={null} />);
      expect(press(document.body, "z")).toBe(false);
      expect(editor.undo).toHaveBeenCalledTimes(3);
    });

    it("hears the keys again when a release was never heard", async () => {
      await start();
      for (const release of [
        () => fireEvent.pointerMove(document.body, { buttons: 0 }),
        () => fireEvent.contextMenu(document.body),
        () => fireEvent.blur(window),
        () => fireEvent.pointerCancel(document.body),
      ]) {
        fireEvent.pointerDown(document.body, { buttons: 1 });
        expect(press(document.body, "z")).toBe(false);
        release();
        expect(press(document.body, "z")).toBe(true);
      }
    });

    it("knows its keys", () => {
      const key = (key: string, mods = {}) =>
        historyKey({
          key,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          altKey: false,
          ...mods,
        });
      expect(key("z", { metaKey: true })).toBe("undo");
      expect(key("Z", { metaKey: true, shiftKey: true })).toBe("redo");
      expect(key("y", { ctrlKey: true })).toBe("redo");
      expect(key("y", { metaKey: true })).toBeNull();
      expect(key("z")).toBeNull();
      expect(key("z", { ctrlKey: true, altKey: true })).toBeNull();
    });
  });

  it("stops the editor when the session ends", async () => {
    const view = render(<EditableMap slug="parks" session={session()} />);
    await waitFor(() => expect(fake.starts).toHaveLength(1));
    await screen.findByText(/Drag a vertex/);
    view.rerender(<EditableMap slug="parks" session={null} />);
    expect(fake.starts[0]?.editor.stop).toHaveBeenCalled();
    expect(screen.queryByRole("toolbar")).toBeNull();
  });
});
