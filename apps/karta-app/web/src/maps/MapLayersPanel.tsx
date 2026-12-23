/**
 * The map editor's layer list: top layer first (the API order is bottom first),
 * with reordering by drag and drop or the keyboard (Move up/down, or
 * Alt+ArrowUp/Down on a row), visibility, opacity, style, remove and zoom to
 * layer; and the "Add layers" picker.
 */
import { Toggle } from "@base-ui/react/toggle";
import { useEffect, useId, useMemo, useState } from "react";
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
import type { Layer, MapLayerInput, Style, StyleLayer } from "../api/types.ts";
import { fieldViews } from "../fields/layerFields.ts";
import { cx } from "../layers/shared.tsx";
import { deriveLegend, inlineSymbols, readLegendSettings } from "../legend/derive.ts";
import type { GetImage } from "../legend/icon.ts";
import { LegendView, Swatch } from "../legend/Legend.tsx";
import { LEGEND_KEY } from "../styles/legendSettings.ts";
import {
  Badge,
  Button,
  Checkbox,
  Collapsible,
  FormDialog,
  IconButton,
  Input,
  NumberField,
  Select,
  Slider,
  Tooltip,
} from "../ui/index.tsx";
import { useReorder } from "../ui/useReorder.ts";
import { addLayers, MAX_MAP_LAYERS, moveLayerTo } from "./draft.ts";
import { UNSEEN_LAYER } from "./layerNames.ts";
import { chooseStyle } from "./overlay.ts";

/** A longer legend shows this many rows until asked for all, as in the viewer. */
const LEGEND_ROWS = 12;

/** What the panel knows of a layer: from GET /api/layers, or the map's own copy. */
export type LayerInfo = Pick<Layer, "id" | "slug" | "title" | "geometryType" | "kind"> & {
  extent: Layer["extent"];
  /** Only from GET /api/layers: the legend shows field labels and formats (D-158). */
  attributes?: Layer["attributes"];
  geometryColumn?: Layer["geometryColumn"];
  fields?: Layer["fields"];
  /** A data raster's encoding, which tells its classes from a ramp. */
  build?: Layer["build"];
};

export function MapLayersPanel({
  layers,
  infoById,
  closedIds,
  saveOpens,
  allLayers,
  onChange,
  onStyles,
  onZoomTo,
  startingStyles,
  getImage,
  disabled = false,
}: {
  /** Read-only: Base UI controls are not disabled by a surrounding fieldset (D-140). */
  disabled?: boolean;
  /** Bottom first. */
  layers: MapLayerInput[];
  /** Without an entry: a layer the map's owner can't read any more. */
  infoById: Map<string, LayerInfo>;
  /** The layers visitors to the public map don't see (D-170). */
  closedIds: ReadonlySet<string>;
  /** Saving the map shows visitors its closed layers again. */
  saveOpens: boolean;
  /** Every layer, for the picker; undefined while loading. */
  allLayers: Layer[] | undefined;
  onChange: (layers: MapLayerInput[]) => void;
  /** Reports each layer's styles once known ([] when they could not be loaded). */
  onStyles: (layerId: string, styles: Style[]) => void;
  onZoomTo: (layerId: string) => void;
  /** The style layers of layers without a style of their own, by slug, once known. */
  startingStyles: Record<string, StyleLayer[]>;
  /** The canvas's images, for icons in legends. */
  getImage: GetImage;
}) {
  const [picking, setPicking] = useState(false);
  const shown = [...layers].reverse();
  const titleOf = (layerId: string) => infoById.get(layerId)?.title ?? UNSEEN_LAYER;
  const reorder = useReorder<HTMLOListElement>({
    ids: shown.map((layer) => layer.layerId),
    titleOf,
    // The list shows the top layer first; the map keeps the bottom one first.
    onMove: (layerId, to) => onChange(moveLayerTo(layers, layerId, layers.length - 1 - to)),
  });

  const update = (layerId: string, change: Partial<MapLayerInput>) =>
    onChange(layers.map((layer) => (layer.layerId === layerId ? { ...layer, ...change } : layer)));

  const full = layers.length >= MAX_MAP_LAYERS;

  return (
    <section aria-labelledby="map-layers-heading" className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <h2 id="map-layers-heading" className="text-sm font-semibold text-neutral-900">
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
        <p className="rounded-md border border-dashed border-neutral-300 p-4 text-center text-sm text-neutral-600">
          No layers yet. Add layers to draw them over the basemap.
        </p>
      ) : (
        <>
          <p id="map-layers-help" className="text-xs text-neutral-500">
            The top of the list is drawn on top. Drag a row by its handle, or press Alt+Up or
            Alt+Down on it.
          </p>
          <ol ref={reorder.listRef} aria-label="Map layers, top first" className="space-y-2">
            {shown.map((layer, index) => (
              <LayerRow
                key={layer.layerId}
                disabled={disabled}
                layer={layer}
                info={infoById.get(layer.layerId)}
                closed={closedIds.has(layer.layerId)}
                saveOpens={saveOpens}
                isTop={index === 0}
                isBottom={index === shown.length - 1}
                reorder={reorder}
                onMove={(by) => reorder.move(layer.layerId, index + by)}
                onChange={(change) => update(layer.layerId, change)}
                onRemove={() => {
                  onChange(layers.filter((item) => item.layerId !== layer.layerId));
                  reorder.setAnnouncement(`${titleOf(layer.layerId)} removed from the map.`);
                }}
                onStyles={onStyles}
                onZoomTo={() => onZoomTo(layer.layerId)}
                startingStyle={startingStyles[infoById.get(layer.layerId)?.slug ?? ""]}
                getImage={getImage}
              />
            ))}
          </ol>
        </>
      )}
      <p aria-live="polite" className="sr-only">
        {reorder.announcement}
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
            reorder.setAnnouncement(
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
  closed,
  saveOpens,
  isTop,
  isBottom,
  reorder,
  onMove,
  onChange,
  onRemove,
  onStyles,
  onZoomTo,
  startingStyle,
  getImage,
  disabled,
}: {
  disabled: boolean;
  layer: MapLayerInput;
  info: LayerInfo | undefined;
  closed: boolean;
  saveOpens: boolean;
  isTop: boolean;
  isBottom: boolean;
  reorder: ReturnType<typeof useReorder<HTMLOListElement>>;
  /** Move this many places down the list; negative is up. */
  onMove: (by: number) => void;
  onChange: (change: Partial<MapLayerInput>) => void;
  onRemove: () => void;
  onStyles: (layerId: string, styles: Style[]) => void;
  onZoomTo: () => void;
  startingStyle: StyleLayer[] | undefined;
  getImage: GetImage;
}) {
  const id = useId();
  const title = info?.title ?? UNSEEN_LAYER;
  const { data, error } = useSWR<{ styles: Style[] }, ApiError>(
    info ? `/api/layers/${layer.layerId}/styles` : null,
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

  const legend = useMemo(() => {
    if (!styles && !error) return null;
    const style = chooseStyle(styles ?? [], layer.styleId);
    const layers = style?.spec.layers ?? startingStyle;
    if (!layers) return null;
    const { attributes, geometryColumn = null, fields } = info ?? {};
    return deriveLegend({
      layers,
      settings: readLegendSettings(style?.spec.metadata?.[LEGEND_KEY]),
      fields: attributes
        ? fieldViews({ attributes, geometryColumn, ...(fields && { fields }) })
        : [],
      opacity: layer.opacity,
      valueStep: info?.build?.encoding?.scale,
    });
  }, [styles, error, layer.styleId, layer.opacity, startingStyle, info]);
  // A lone swatch goes beside the title, as in the viewer.
  const swatch = legend && inlineSymbols(legend);

  return (
    <li
      aria-label={title}
      {...reorder.rowProps(layer.layerId)}
      className={cx(
        "rounded-md border bg-surface p-2",
        reorder.isDropTarget(layer.layerId)
          ? "border-primary-500 ring-2 ring-primary-200"
          : "border-neutral-200",
        reorder.isDragging(layer.layerId) && "opacity-50",
      )}
    >
      <div className="flex items-center gap-1">
        <IconButton
          label={`Reorder ${title}`}
          {...reorder.handleProps(layer.layerId)}
          aria-describedby="map-layers-help"
          className="cursor-grab p-1 text-neutral-400 hover:bg-transparent hover:text-neutral-700"
        >
          <LuGripVertical className="size-4" aria-hidden />
        </IconButton>
        <Tooltip label={layer.visible ? "Visible: click to hide" : "Hidden: click to show"}>
          {/* Base UI Toggle; pressed is the normal state here, so it keeps the row's look. */}
          <Toggle
            pressed={layer.visible}
            disabled={disabled}
            onPressedChange={(visible) => onChange({ visible })}
            aria-label={`Show ${title}`}
            className="rounded p-1 text-neutral-600 hover:bg-neutral-100 focus-visible:outline-2 focus-visible:outline-primary-600"
          >
            {layer.visible ? (
              <LuEye className="size-4" aria-hidden />
            ) : (
              <LuEyeOff className="size-4 text-neutral-400" aria-hidden />
            )}
          </Toggle>
        </Tooltip>
        {swatch && layer.visible && <Swatch symbols={swatch} getImage={getImage} />}
        <span
          className={cx(
            "min-w-0 flex-1 truncate font-medium",
            !layer.visible && "text-neutral-500",
          )}
          title={title}
        >
          {title}
        </span>
        <IconButton
          className="p-1"
          label={`Move ${title} up`}
          disabled={isTop}
          onClick={() => onMove(-1)}
        >
          <LuArrowUp className="size-4" aria-hidden />
        </IconButton>
        <IconButton
          className="p-1"
          label={`Move ${title} down`}
          disabled={isBottom}
          onClick={() => onMove(1)}
        >
          <LuArrowDown className="size-4" aria-hidden />
        </IconButton>
        <IconButton
          className="p-1"
          label={`Zoom to ${title}`}
          disabled={!info?.extent}
          onClick={onZoomTo}
        >
          <LuZoomIn className="size-4" aria-hidden />
        </IconButton>
        <IconButton className="p-1" label={`Remove ${title}`} onClick={onRemove}>
          <LuTrash2 className="size-4" aria-hidden />
        </IconButton>
      </div>
      {closed && (
        <p className="mt-1 pl-7 text-xs text-amber-800">
          Visitors no longer see this layer.
          {saveOpens && " Saving the map shows it to them again."}
        </p>
      )}
      {info && (
        <div className="mt-2 grid gap-2 pl-7">
          <div className="flex items-center gap-2">
            <label htmlFor={`${id}-style`} className="w-14 shrink-0 text-xs text-neutral-600">
              Style
            </label>
            <Select
              id={`${id}-style`}
              aria-label={`Style of ${title}`}
              disabled={disabled}
              className="min-w-0 flex-1"
              value={layer.styleId ?? ""}
              onValueChange={(next) => onChange({ styleId: next || null })}
              options={[
                { value: "", label: defaultStyle ? `Default (${defaultStyle.name})` : "Default" },
                ...(styles ?? []).map((style) => ({ value: style.id, label: style.name })),
                // A chosen style not (yet) in the list stays selectable.
                ...(layer.styleId && styles && !styles.some((style) => style.id === layer.styleId)
                  ? [{ value: layer.styleId, label: "Unknown style" }]
                  : []),
              ]}
            />
          </div>
          <div className="flex items-center gap-2">
            <label htmlFor={`${id}-opacity`} className="w-14 shrink-0 text-xs text-neutral-600">
              Opacity
            </label>
            <Slider
              id={`${id}-opacity`}
              min={0}
              max={100}
              step={1}
              value={percent}
              aria-label={`Opacity of ${title}`}
              valueText={(value) => `${value} %`}
              disabled={disabled}
              onValueChange={setPercent}
              className="min-w-0 flex-1"
            />
            <PercentField
              label={`Opacity of ${title} in percent`}
              disabled={disabled}
              value={percent}
              onChange={setPercent}
            />
            <span className="text-xs text-neutral-500" aria-hidden>
              %
            </span>
          </div>
          {legend && !swatch && layer.visible && (
            <Collapsible summary="Legend" defaultOpen triggerClassName="text-xs">
              {/* A read-only map's fieldset turns "Show all" off too: scroll instead. */}
              {disabled ? (
                <div className="max-h-64 overflow-y-auto">
                  <LegendView legend={legend} getImage={getImage} />
                </div>
              ) : (
                <LegendView legend={legend} getImage={getImage} limit={LEGEND_ROWS} />
              )}
            </Collapsible>
          )}
        </div>
      )}
    </li>
  );
}

/** The opacity as a number, 0 to 100 (Base UI NumberField; leaving it clamps). */
function PercentField({
  label,
  value,
  disabled,
  onChange,
}: {
  label: string;
  value: number;
  disabled: boolean;
  onChange: (value: number) => void;
}) {
  return (
    <NumberField
      aria-label={label}
      disabled={disabled}
      min={0}
      max={100}
      step={1}
      value={value}
      onValueChange={(next) => {
        if (next !== null && next >= 0 && next <= 100) onChange(next);
      }}
      className="w-28 shrink-0"
    />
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
          className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-neutral-400"
          aria-hidden
        />
        <Input
          type="search"
          aria-label="Search layers"
          placeholder="Search by title or slug"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="pl-8"
        />
      </div>
      {allLayers === undefined ? (
        <p className="text-sm text-neutral-600">Loading layers…</p>
      ) : matches.length === 0 ? (
        <p className="text-sm text-neutral-600">
          {allLayers.length === 0 ? "There are no layers yet." : "No layer matches."}
        </p>
      ) : (
        <ul aria-label="Layers" className="max-h-72 divide-y divide-neutral-100 overflow-y-auto">
          {matches.map((layer) => {
            const already = onMap.has(layer.id);
            const raster = layer.kind === "raster";
            const disabled = already;
            return (
              <li key={layer.id}>
                <Checkbox
                  className={cx("py-1.5", disabled ? "text-neutral-400" : "text-neutral-900")}
                  checked={already || selected.includes(layer.id)}
                  disabled={disabled}
                  onCheckedChange={(checked) =>
                    setSelected((current) =>
                      checked
                        ? [...current, layer.id]
                        : current.filter((item) => item !== layer.id),
                    )
                  }
                  label={
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="min-w-0 truncate">{layer.title}</span>
                      {already ? (
                        <Badge>On the map</Badge>
                      ) : raster ? (
                        <Badge>Raster</Badge>
                      ) : (
                        <span className="text-xs text-neutral-500">{layer.geometryType ?? ""}</span>
                      )}
                    </span>
                  }
                />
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
