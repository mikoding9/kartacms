/**
 * The map editor's layer list: top layer first (the API order is bottom first),
 * with reordering by drag and drop or the keyboard (Move up/down, or
 * Alt+ArrowUp/Down on a row), visibility, opacity, style, remove and zoom to
 * layer; and the "Add layers" picker.
 */
import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  LuArrowDown,
  LuArrowUp,
  LuEye,
  LuEyeOff,
  LuGripVertical,
  LuPlus,
  LuSearch,
  LuTrash2,
  LuZoomIn,
} from "react-icons/lu";
import useSWR from "swr";
import type { ApiError } from "../api/client.ts";
import type { Layer, MapLayerInput, Style } from "../api/types.ts";
import { cx } from "../layers/shared.tsx";
import { Badge, Button, FormDialog } from "../ui/index.tsx";
import { addLayers, MAX_MAP_LAYERS, moveLayer, moveLayerTo } from "./draft.ts";

/** What the panel knows of a layer: from GET /api/layers, or the map's own copy. */
export type LayerInfo = Pick<Layer, "id" | "slug" | "title" | "geometryType" | "kind"> & {
  extent: Layer["extent"];
};

export function MapLayersPanel({
  layers,
  infoById,
  allLayers,
  onChange,
  onStyles,
  onZoomTo,
}: {
  /** Bottom first. */
  layers: MapLayerInput[];
  infoById: Map<string, LayerInfo>;
  /** Every layer, for the picker; undefined while loading. */
  allLayers: Layer[] | undefined;
  onChange: (layers: MapLayerInput[]) => void;
  /** Reports each layer's styles once known ([] when they could not be loaded). */
  onStyles: (layerId: string, styles: Style[]) => void;
  onZoomTo: (layerId: string) => void;
}) {
  const [picking, setPicking] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const [dragging, setDragging] = useState<string | null>(null);
  const [armed, setArmed] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [focusHandle, setFocusHandle] = useState<string | null>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const shown = [...layers].reverse();
  const titleOf = (layerId: string) => infoById.get(layerId)?.title ?? "Unknown layer";

  // After a keyboard move React re-orders the rows; put the focus back on the moved row.
  useEffect(() => {
    if (!focusHandle) return;
    const handle = listRef.current?.querySelector<HTMLElement>(
      `[data-handle="${CSS.escape(focusHandle)}"]`,
    );
    handle?.focus();
    setFocusHandle(null);
  }, [focusHandle]);

  const move = (layerId: string, by: number, keyboard: boolean) => {
    const next = moveLayer(layers, layerId, by);
    if (next === layers) return;
    onChange(next);
    const position = next.length - next.findIndex((layer) => layer.layerId === layerId);
    setAnnouncement(`${titleOf(layerId)} moved to position ${position} of ${next.length}.`);
    if (keyboard) setFocusHandle(layerId);
  };

  const update = (layerId: string, change: Partial<MapLayerInput>) =>
    onChange(layers.map((layer) => (layer.layerId === layerId ? { ...layer, ...change } : layer)));

  const onRowKeyDown = (event: KeyboardEvent<HTMLLIElement>, layerId: string) => {
    if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
    const target = event.target as HTMLElement;
    if (target.closest("input, select, textarea")) return;
    event.preventDefault();
    move(layerId, event.key === "ArrowUp" ? 1 : -1, true);
  };

  const full = layers.length >= MAX_MAP_LAYERS;

  return (
    <section aria-labelledby="map-layers-heading" className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <h2 id="map-layers-heading" className="text-sm font-semibold text-gray-900">
          Layers
        </h2>
        <Button
          onClick={() => setPicking(true)}
          disabled={full}
          title={full ? `A map holds at most ${MAX_MAP_LAYERS} layers.` : undefined}
        >
          <LuPlus className="size-4" aria-hidden />
          Add layers
        </Button>
      </div>
      {layers.length === 0 ? (
        <p className="rounded-md border border-dashed border-gray-300 p-4 text-center text-sm text-gray-600">
          No layers yet. Add layers to draw them over the basemap.
        </p>
      ) : (
        <>
          <p id="map-layers-help" className="text-xs text-gray-500">
            The top of the list is drawn on top. Drag a row by its handle, or press Alt+Up or
            Alt+Down on it.
          </p>
          <ol ref={listRef} aria-label="Map layers, top first" className="space-y-2">
            {shown.map((layer, index) => (
              <LayerRow
                key={layer.layerId}
                layer={layer}
                info={infoById.get(layer.layerId)}
                isTop={index === 0}
                isBottom={index === shown.length - 1}
                dragging={dragging === layer.layerId}
                dropTarget={dropTarget === layer.layerId && dragging !== layer.layerId}
                draggable={armed === layer.layerId}
                onArm={() => setArmed(layer.layerId)}
                onDragStart={() => setDragging(layer.layerId)}
                onDragEnd={() => {
                  setDragging(null);
                  setArmed(null);
                  setDropTarget(null);
                }}
                onDragOver={() => setDropTarget(layer.layerId)}
                onDrop={() => {
                  if (dragging && dragging !== layer.layerId) {
                    const to = layers.findIndex((item) => item.layerId === layer.layerId);
                    const next = moveLayerTo(layers, dragging, to);
                    onChange(next);
                    setAnnouncement(
                      `${titleOf(dragging)} moved to position ${index + 1} of ${next.length}.`,
                    );
                  }
                  setDragging(null);
                  setArmed(null);
                  setDropTarget(null);
                }}
                onKeyDown={(event) => onRowKeyDown(event, layer.layerId)}
                onMove={(by) => move(layer.layerId, by, true)}
                onChange={(change) => update(layer.layerId, change)}
                onRemove={() => {
                  onChange(layers.filter((item) => item.layerId !== layer.layerId));
                  setAnnouncement(`${titleOf(layer.layerId)} removed from the map.`);
                }}
                onStyles={onStyles}
                onZoomTo={() => onZoomTo(layer.layerId)}
              />
            ))}
          </ol>
        </>
      )}
      <p aria-live="polite" className="sr-only">
        {announcement}
      </p>
      {picking && (
        <AddLayersDialog
          allLayers={allLayers}
          onMap={new Set(layers.map((layer) => layer.layerId))}
          room={MAX_MAP_LAYERS - layers.length}
          onClose={() => setPicking(false)}
          onAdd={(ids) => {
            setPicking(false);
            if (ids.length === 0) return;
            onChange(addLayers(layers, ids));
            setAnnouncement(
              ids.length === 1 ? "1 layer added on top." : `${ids.length} layers added on top.`,
            );
          }}
        />
      )}
    </section>
  );
}

function LayerRow({
  layer,
  info,
  isTop,
  isBottom,
  dragging,
  dropTarget,
  draggable,
  onArm,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDrop,
  onKeyDown,
  onMove,
  onChange,
  onRemove,
  onStyles,
  onZoomTo,
}: {
  layer: MapLayerInput;
  info: LayerInfo | undefined;
  isTop: boolean;
  isBottom: boolean;
  dragging: boolean;
  dropTarget: boolean;
  draggable: boolean;
  onArm: () => void;
  onDragStart: () => void;
  onDragEnd: () => void;
  onDragOver: () => void;
  onDrop: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLLIElement>) => void;
  onMove: (by: number) => void;
  onChange: (change: Partial<MapLayerInput>) => void;
  onRemove: () => void;
  onStyles: (layerId: string, styles: Style[]) => void;
  onZoomTo: () => void;
}) {
  const id = useId();
  const title = info?.title ?? "Unknown layer";
  const isVector = info?.kind !== "raster";
  const { data, error } = useSWR<{ styles: Style[] }, ApiError>(
    isVector ? `/api/layers/${layer.layerId}/styles` : null,
  );
  const styles = data?.styles;
  useEffect(() => {
    if (styles) onStyles(layer.layerId, styles);
    else if (error) onStyles(layer.layerId, []);
  }, [styles, error, layer.layerId, onStyles]);

  const defaultStyle = styles?.find((style) => style.isDefault);
  const percent = Math.round(layer.opacity * 100);
  const setPercent = (value: number) => {
    if (!Number.isFinite(value)) return;
    onChange({ opacity: Math.min(100, Math.max(0, Math.round(value))) / 100 });
  };

  return (
    <li
      aria-label={title}
      draggable={draggable}
      onDragStart={(event) => {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", layer.layerId);
        onDragStart();
      }}
      onDragEnd={onDragEnd}
      onDragOver={(event) => {
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        onDragOver();
      }}
      onDrop={(event) => {
        event.preventDefault();
        onDrop();
      }}
      onKeyDown={onKeyDown}
      className={cx(
        "rounded-md border bg-white p-2",
        dropTarget ? "border-blue-500 ring-2 ring-blue-200" : "border-gray-200",
        dragging && "opacity-50",
      )}
    >
      <div className="flex items-center gap-1">
        <button
          type="button"
          data-handle={layer.layerId}
          aria-label={`Reorder ${title}`}
          aria-describedby="map-layers-help"
          onPointerDown={onArm}
          className="cursor-grab rounded p-1 text-gray-400 hover:text-gray-700 focus-visible:outline-2 focus-visible:outline-blue-600"
        >
          <LuGripVertical className="size-4" aria-hidden />
        </button>
        <button
          type="button"
          aria-pressed={layer.visible}
          aria-label={`Show ${title}`}
          title={layer.visible ? "Visible: click to hide" : "Hidden: click to show"}
          onClick={() => onChange({ visible: !layer.visible })}
          className="rounded p-1 text-gray-600 hover:bg-gray-100 focus-visible:outline-2 focus-visible:outline-blue-600"
        >
          {layer.visible ? (
            <LuEye className="size-4" aria-hidden />
          ) : (
            <LuEyeOff className="size-4 text-gray-400" aria-hidden />
          )}
        </button>
        <span
          className={cx("min-w-0 flex-1 truncate font-medium", !layer.visible && "text-gray-500")}
          title={title}
        >
          {title}
        </span>
        <IconButton label={`Move ${title} up`} disabled={isTop} onClick={() => onMove(1)}>
          <LuArrowUp className="size-4" aria-hidden />
        </IconButton>
        <IconButton label={`Move ${title} down`} disabled={isBottom} onClick={() => onMove(-1)}>
          <LuArrowDown className="size-4" aria-hidden />
        </IconButton>
        <IconButton label={`Zoom to ${title}`} disabled={!info?.extent} onClick={onZoomTo}>
          <LuZoomIn className="size-4" aria-hidden />
        </IconButton>
        <IconButton label={`Remove ${title}`} onClick={onRemove}>
          <LuTrash2 className="size-4" aria-hidden />
        </IconButton>
      </div>
      {isVector ? (
        <div className="mt-2 grid gap-2 pl-7">
          <div className="flex items-center gap-2">
            <label htmlFor={`${id}-style`} className="w-14 shrink-0 text-xs text-gray-600">
              Style
            </label>
            <select
              id={`${id}-style`}
              aria-label={`Style of ${title}`}
              value={layer.styleId ?? ""}
              onChange={(event) => onChange({ styleId: event.target.value || null })}
              className="min-w-0 flex-1 rounded-md border border-gray-300 bg-white px-2 py-1 text-xs"
            >
              <option value="">
                {defaultStyle ? `Default (${defaultStyle.name})` : "Default"}
              </option>
              {styles?.map((style) => (
                <option key={style.id} value={style.id}>
                  {style.name}
                </option>
              ))}
              {/* A chosen style not (yet) in the list stays selectable. */}
              {layer.styleId && styles && !styles.some((style) => style.id === layer.styleId) && (
                <option value={layer.styleId}>Unknown style</option>
              )}
            </select>
          </div>
          <div className="flex items-center gap-2">
            <label htmlFor={`${id}-opacity`} className="w-14 shrink-0 text-xs text-gray-600">
              Opacity
            </label>
            <input
              id={`${id}-opacity`}
              type="range"
              min={0}
              max={100}
              step={1}
              value={percent}
              aria-label={`Opacity of ${title}`}
              aria-valuetext={`${percent} %`}
              onChange={(event) => setPercent(Number(event.target.value))}
              className="min-w-0 flex-1 accent-blue-600"
            />
            <PercentField
              label={`Opacity of ${title} in percent`}
              value={percent}
              onChange={setPercent}
            />
            <span className="text-xs text-gray-500" aria-hidden>
              %
            </span>
          </div>
        </div>
      ) : (
        <p className="mt-1 pl-7 text-xs text-gray-500">Raster layers are not drawn in maps yet.</p>
      )}
    </li>
  );
}

/**
 * The opacity as a number, 0 to 100. It keeps its own text while typing, so
 * the field can be cleared and retyped; a valid number applies at once.
 */
function PercentField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: number;
  onChange: (value: number) => void;
}) {
  const [text, setText] = useState(String(value));
  const [editing, setEditing] = useState(false);
  return (
    <input
      type="number"
      min={0}
      max={100}
      step={1}
      value={editing ? text : String(value)}
      aria-label={label}
      onFocus={() => {
        setText(String(value));
        setEditing(true);
      }}
      onBlur={() => setEditing(false)}
      onChange={(event) => {
        const next = event.target.value;
        setText(next);
        const number = Number(next);
        if (next.trim() !== "" && Number.isFinite(number) && number >= 0 && number <= 100) {
          onChange(number);
        }
      }}
      className="w-16 rounded-md border border-gray-300 bg-white px-2 py-1 text-right text-xs tabular-nums"
    />
  );
}

function IconButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="rounded p-1 text-gray-600 hover:bg-gray-100 focus-visible:outline-2 focus-visible:outline-blue-600 disabled:cursor-not-allowed disabled:text-gray-300 disabled:hover:bg-transparent"
    >
      {children}
    </button>
  );
}

function AddLayersDialog({
  allLayers,
  onMap,
  room,
  onClose,
  onAdd,
}: {
  allLayers: Layer[] | undefined;
  onMap: Set<string>;
  room: number;
  onClose: () => void;
  onAdd: (layerIds: string[]) => void;
}) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return (allLayers ?? []).filter(
      (layer) =>
        needle === "" ||
        layer.title.toLowerCase().includes(needle) ||
        layer.slug.toLowerCase().includes(needle),
    );
  }, [allLayers, query]);
  const tooMany = selected.length > room;

  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Add layers"
      description="New layers go on top, with their default style."
      submitLabel={
        selected.length === 0
          ? "Add layers"
          : selected.length === 1
            ? "Add 1 layer"
            : `Add ${selected.length} layers`
      }
      submitDisabled={selected.length === 0 || tooMany}
      onSubmit={() => {
        // In the order of the list, so the first chosen ends up lowest of the new ones.
        const order = (allLayers ?? []).map((layer) => layer.id);
        onAdd([...selected].sort((a, b) => order.indexOf(a) - order.indexOf(b)));
      }}
    >
      <div className="relative">
        <LuSearch
          className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-gray-400"
          aria-hidden
        />
        <input
          type="search"
          aria-label="Search layers"
          placeholder="Search by title or slug"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="w-full rounded-md border border-gray-300 bg-white py-1.5 pr-3 pl-8 text-sm focus:border-blue-600 focus:outline-2 focus:outline-blue-600/30"
        />
      </div>
      {allLayers === undefined ? (
        <p className="text-sm text-gray-600">Loading layers…</p>
      ) : matches.length === 0 ? (
        <p className="text-sm text-gray-600">
          {allLayers.length === 0 ? "There are no layers yet." : "No layer matches."}
        </p>
      ) : (
        <ul aria-label="Layers" className="max-h-72 divide-y divide-gray-100 overflow-y-auto">
          {matches.map((layer) => {
            const already = onMap.has(layer.id);
            const raster = layer.kind !== "vector";
            const disabled = already || raster;
            return (
              <li key={layer.id}>
                <label
                  className={cx(
                    "flex items-center gap-2 py-1.5 text-sm",
                    disabled ? "text-gray-400" : "cursor-pointer text-gray-900",
                  )}
                >
                  <input
                    type="checkbox"
                    checked={already || selected.includes(layer.id)}
                    disabled={disabled}
                    onChange={(event) =>
                      setSelected((current) =>
                        event.target.checked
                          ? [...current, layer.id]
                          : current.filter((item) => item !== layer.id),
                      )
                    }
                    className="accent-blue-600"
                  />
                  <span className="min-w-0 flex-1 truncate">{layer.title}</span>
                  {already ? (
                    <Badge>On the map</Badge>
                  ) : raster ? (
                    <Badge>Raster</Badge>
                  ) : (
                    <span className="text-xs text-gray-500">{layer.geometryType ?? ""}</span>
                  )}
                </label>
              </li>
            );
          })}
        </ul>
      )}
      {tooMany && (
        <p className="text-xs text-red-600">
          A map holds at most {MAX_MAP_LAYERS} layers: choose {room} or fewer.
        </p>
      )}
    </FormDialog>
  );
}
