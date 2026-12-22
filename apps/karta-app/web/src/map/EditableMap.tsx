/**
 * The Data tab's preview with an edit mode (D-129). Without an edit session it is
 * a LayerMap. With one, terra-draw starts on the map (map/editing.ts, imported
 * only then), loads the feature's geometry and shows a toolbar: Select and
 * reshape, and a Draw tool per shape the layer holds. Every change goes to
 * `session.onChange`; saving and cancelling belong to the feature form beside it.
 */
import type { Map as MapLibreMap } from "maplibre-gl";
import { useEffect, useRef, useState } from "react";
import { LuMapPin, LuMousePointer2, LuPenLine, LuPentagon, LuTrash2 } from "react-icons/lu";
import type { Geometry } from "../api/types.ts";
import { Alert, Spinner } from "../ui/index.tsx";
import {
  type DrawMode,
  drawModes,
  type Editor,
  type EditorMode,
  geometryFamily,
  startEditor,
} from "./editing.ts";
import type { BBox, HighlightTarget } from "./highlight.ts";
import { LayerMap } from "./LayerMap.tsx";

export interface EditSession {
  /** A new key loads `geometry` again (another feature, or "Load their version"). */
  key: string;
  /** The layer's geometry type, e.g. `MultiPolygon`. */
  geometryType: string | null;
  geometry: Geometry | null;
  /** Start with the first drawing tool (a new feature) instead of selecting the shape. */
  draw: boolean;
  onChange: (geometry: Geometry | null) => void;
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

const cx = (...classes: (string | false | null | undefined)[]) => classes.filter(Boolean).join(" ");

export function EditableMap({
  slug,
  highlight,
  tilesVersion,
  session,
}: {
  slug: string;
  highlight?: BBox | HighlightTarget | null | undefined;
  tilesVersion?: number | undefined;
  session: EditSession | null;
}) {
  const [map, setMap] = useState<MapLibreMap | null>(null);
  const [status, setStatus] = useState<EditorStatus>({ kind: "idle" });
  const [mode, setMode] = useState<EditorMode>("select");
  const [selected, setSelected] = useState(false);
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
    startEditor(map, {
      geometryType: current.geometryType,
      onChange: (geometry) => sessionRef.current?.onChange(geometry),
      onState: (state) => {
        if (cancelled) return;
        setMode(state.mode);
        setSelected(state.selected);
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
          setStatus({ kind: "error", message: "The drawing tools could not be loaded." });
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

  return (
    <div className="relative h-full">
      <LayerMap
        slug={slug}
        highlight={session ? null : highlight}
        tilesVersion={tilesVersion}
        editing={session !== null}
        onMapReady={setMap}
      />
      {session && (
        <div className="absolute right-2 bottom-8 left-2 z-10 flex flex-col items-start gap-2 sm:right-auto sm:max-w-md">
          <div
            role="toolbar"
            aria-label="Edit geometry"
            className="flex flex-wrap items-center gap-1 rounded-md bg-surface/95 p-1 shadow"
          >
            <ToolButton
              label="Select and reshape"
              pressed={mode === "select"}
              disabled={!canDraw}
              onClick={() => editorRef.current?.setMode("select")}
            >
              <LuMousePointer2 aria-hidden className="size-4" />
            </ToolButton>
            {modes.map((drawMode) => {
              const Icon = DRAW_ICON[drawMode];
              return (
                <ToolButton
                  key={drawMode}
                  label={DRAW_LABEL[drawMode]}
                  pressed={mode === drawMode}
                  disabled={!canDraw}
                  onClick={() => editorRef.current?.setMode(drawMode)}
                >
                  <Icon aria-hidden className="size-4" />
                </ToolButton>
              );
            })}
            <ToolButton
              label="Remove shape"
              disabled={!canDraw || !selected}
              onClick={() => editorRef.current?.removeSelected()}
            >
              <LuTrash2 aria-hidden className="size-4" />
            </ToolButton>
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

function ToolButton({
  label,
  pressed,
  disabled,
  onClick,
  children,
}: {
  label: string;
  pressed?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className={cx(
        "inline-flex size-8 items-center justify-center rounded",
        "focus-visible:outline-2 focus-visible:outline-primary-600 disabled:cursor-not-allowed disabled:text-neutral-400",
        pressed ? "bg-primary-600 text-on-primary" : "text-neutral-700 hover:bg-neutral-100",
      )}
    >
      {children}
    </button>
  );
}
