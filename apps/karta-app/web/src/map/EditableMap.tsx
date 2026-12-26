/**
 * The Data tab's preview with an edit mode (D-129). Without an edit session it is
 * a LayerMap. With one, terra-draw starts on the map (map/editing.ts, imported
 * only then), loads the feature's geometry and shows a toolbar: Select and
 * reshape, a Draw tool per shape the layer holds, and Undo and Redo, which also
 * have their usual keys (D-181). Every change goes to `session.onChange`; saving and cancelling belong to the feature form beside it.
 */
import type { Map as MapLibreMap } from "maplibre-gl";
import { useEffect, useRef, useState } from "react";
import {
  LuMapPin,
  LuMousePointer2,
  LuPenLine,
  LuPentagon,
  LuRedo2,
  LuTrash2,
  LuUndo2,
} from "react-icons/lu";
import type { Geometry } from "../api/types.ts";
import { Alert, IconButton, Spinner, Toggle, ToggleGroup, Tooltip } from "../ui/index.tsx";
import {
  type DrawMode,
  drawModes,
  type Editor,
  type EditorMode,
  type EditorState,
  geometryFamily,
  startEditor,
} from "./editing.ts";
import type { BBox, HighlightTarget } from "./highlight.ts";
import { LayerMap } from "./LayerMap.tsx";

type LayerMapProps = Parameters<typeof LayerMap>[0];

export interface EditSession {
  /** A new key loads `geometry` again (another feature, or "Load their version"). */
  key: string;
  /** The layer's geometry type, e.g. `MultiPolygon`. */
  geometryType: string | null;
  geometry: Geometry | null;
  /** Start with the first drawing tool (a new feature) instead of selecting the shape. */
  draw: boolean;
  /** `changed` is false once every change is undone. */
  onChange: (geometry: Geometry | null, changed: boolean) => void;
}

const DRAW_LABEL: Record<DrawMode, string> = {
  point: "Draw point",
  linestring: "Draw line",
  polygon: "Draw polygon",
};

const DRAW_ICON: Record<DrawMode, typeof LuPenLine> = {
  point: LuMapPin,
  linestring: LuPenLine,
  polygon: LuPentagon,
};

const HINT: Record<EditorMode, string> = {
  select: "Click a shape to select it. Drag a vertex to move it, or a midpoint to add one.",
  point: "Click the map to place a point.",
  linestring: "Click to add vertices. Click the last vertex again or press Enter to finish.",
  polygon: "Click to add corners. Click the first corner or press Enter to finish.",
};

type EditorStatus =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ready"; reshapable: boolean }
  | { kind: "error"; message: string };

const INITIAL: EditorState = { mode: "select", selected: false, canUndo: false, canRedo: false };

/** Undo or redo, from a key press; null for any other. Ctrl+Y redoes too. */
export function historyKey(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey">,
): "undo" | "redo" | null {
  if (event.altKey || event.ctrlKey === event.metaKey) return null;
  const key = event.key.toLowerCase();
  if (key === "z") return event.shiftKey ? "redo" : "undo";
  return key === "y" && event.ctrlKey && !event.shiftKey ? "redo" : null;
}

const NOT_TEXT = ["button", "checkbox", "color", "file", "radio", "range", "reset", "submit"];

/** Whether the keys belong to what has the focus: text has its own undo, a dialog is in front. */
function keepsKeys(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest("[role=dialog], [role=alertdialog]")) return true;
  const field = target.closest("input, textarea, select, [contenteditable]");
  if (!field) return false;
  if (field instanceof HTMLInputElement) return !NOT_TEXT.includes(field.type);
  return field.getAttribute("contenteditable") !== "false";
}

export function EditableMap({
  slug,
  highlight,
  tilesVersion,
  session,
  hover,
  onFeatureClick,
  onViewChange,
}: {
  slug: string;
  highlight?: BBox | HighlightTarget | null | undefined;
  tilesVersion?: number | undefined;
  session: EditSession | null;
} & Pick<LayerMapProps, "hover" | "onFeatureClick" | "onViewChange">) {
  const [map, setMap] = useState<MapLibreMap | null>(null);
  const [status, setStatus] = useState<EditorStatus>({ kind: "idle" });
  const [{ mode, selected, canUndo, canRedo }, setState] = useState<EditorState>(INITIAL);
  const editorRef = useRef<Editor | null>(null);
  const sessionRef = useRef(session);
  sessionRef.current = session;

  const key = session?.key ?? null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a session is read through a ref; its key restarts the editor.
  useEffect(() => {
    const current = sessionRef.current;
    if (!map || !current) {
      setStatus({ kind: "idle" });
      return;
    }
    let cancelled = false;
    let editor: Editor | null = null;
    setStatus({ kind: "loading" });
    setState(INITIAL);
    startEditor(map, {
      geometryType: current.geometryType,
      onChange: (geometry, changed) => sessionRef.current?.onChange(geometry, changed),
      onState: (state) => {
        if (!cancelled) setState(state);
      },
    }).then(
      (started) => {
        if (cancelled) {
          started.stop();
          return;
        }
        editor = started;
        editorRef.current = started;
        const reshapable = started.load(current.geometry);
        const first = drawModes(geometryFamily(current.geometryType))[0];
        started.setMode(current.draw && first ? first : "select");
        setStatus({ kind: "ready", reshapable });
      },
      () => {
        if (!cancelled) {
          setStatus({
            kind: "error",
            message: "The drawing tools could not be loaded. Reload the page.",
          });
        }
      },
    );
    return () => {
      cancelled = true;
      editor?.stop();
      editorRef.current = null;
    };
  }, [map, key]);

  const modes = session ? drawModes(geometryFamily(session.geometryType)) : [];
  const ready = status.kind === "ready";
  const canDraw = ready && status.reshapable;

  // On the window: the focus is on the map, on a toolbar button, or nowhere.
  useEffect(() => {
    if (!canDraw) return;
    let pressed = false;
    // From the buttons themselves: a release outside the window is never heard, but
    // the next move says it. A menu or another window takes the release for good.
    const track = (event: PointerEvent) => {
      pressed = event.buttons !== 0;
    };
    const released = () => {
      pressed = false;
    };
    const pointer = ["pointerdown", "pointermove", "pointerup"] as const;
    const over = ["pointercancel", "contextmenu", "blur"] as const;
    const onKeyDown = (event: KeyboardEvent) => {
      const move = historyKey(event);
      // Not in the middle of a drag: the shape under the pointer would be swapped.
      if (!move || pressed || event.defaultPrevented || keepsKeys(event.target)) return;
      if (editorRef.current?.[move]()) event.preventDefault();
    };
    for (const type of pointer) window.addEventListener(type, track, true);
    for (const type of over) window.addEventListener(type, released, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      for (const type of pointer) window.removeEventListener(type, track, true);
      for (const type of over) window.removeEventListener(type, released, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [canDraw]);

  return (
    <div className="relative h-full">
      <LayerMap
        slug={slug}
        highlight={session ? null : highlight}
        tilesVersion={tilesVersion}
        editing={session !== null}
        onMapReady={setMap}
        hover={session ? null : hover}
        onFeatureClick={onFeatureClick}
        onViewChange={onViewChange}
      />
      {session && (
        <div className="absolute right-2 bottom-8 left-2 pointer-events-none z-10 flex flex-col items-start gap-2 sm:right-auto sm:max-w-md">
          <div
            role="toolbar"
            aria-label="Edit geometry"
            className="pointer-events-auto flex flex-wrap items-center gap-1 rounded-md bg-surface/95 p-1 shadow"
          >
            {/* One tool at a time (Base UI ToggleGroup); the editor reports the mode back. */}
            <ToggleGroup
              aria-label="Tool"
              value={[mode]}
              onValueChange={(next) => {
                const tool = next[0] as EditorMode | undefined;
                if (tool) editorRef.current?.setMode(tool);
              }}
              className="flex flex-wrap items-center gap-1"
            >
              <ToolToggle value="select" label="Select and reshape" disabled={!canDraw}>
                <LuMousePointer2 aria-hidden className="size-4" />
              </ToolToggle>
              {modes.map((drawMode) => {
                const Icon = DRAW_ICON[drawMode];
                return (
                  <ToolToggle
                    key={drawMode}
                    value={drawMode}
                    label={DRAW_LABEL[drawMode]}
                    disabled={!canDraw}
                  >
                    <Icon aria-hidden className="size-4" />
                  </ToolToggle>
                );
              })}
            </ToggleGroup>
            <IconButton
              label="Remove shape"
              disabled={!canDraw || !selected}
              onClick={() => editorRef.current?.removeSelected()}
              className="size-8 text-neutral-700"
            >
              <LuTrash2 aria-hidden className="size-4" />
            </IconButton>
            <IconButton
              label="Undo"
              aria-keyshortcuts="Control+Z Meta+Z"
              disabled={!canDraw || !canUndo}
              onClick={() => editorRef.current?.undo()}
              className="size-8 text-neutral-700"
            >
              <LuUndo2 aria-hidden className="size-4" />
            </IconButton>
            <IconButton
              label="Redo"
              aria-keyshortcuts="Control+Shift+Z Meta+Shift+Z Control+Y"
              disabled={!canDraw || !canRedo}
              onClick={() => editorRef.current?.redo()}
              className="size-8 text-neutral-700"
            >
              <LuRedo2 aria-hidden className="size-4" />
            </IconButton>
            {status.kind === "loading" && (
              <Spinner className="size-4" label="Loading drawing tools" />
            )}
          </div>
          {status.kind === "ready" && (
            <p className="rounded-md bg-surface/95 px-2 py-1 text-xs text-neutral-700 shadow">
              {status.reshapable
                ? HINT[mode]
                : "This geometry cannot be reshaped here. Its attributes can still be changed."}
            </p>
          )}
          {status.kind === "error" && <Alert>{status.message}</Alert>}
        </div>
      )}
    </div>
  );
}

function ToolToggle({
  value,
  label,
  disabled,
  children,
}: {
  value: EditorMode;
  label: string;
  disabled: boolean;
  children: React.ReactNode;
}) {
  return (
    <Tooltip label={label}>
      <Toggle
        value={value}
        aria-label={label}
        disabled={disabled}
        className="size-8 justify-center"
      >
        {children}
      </Toggle>
    </Tooltip>
  );
}
