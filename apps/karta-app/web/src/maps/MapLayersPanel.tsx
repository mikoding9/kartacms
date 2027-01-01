/**
 * The map editor's layer list: top layer first (the API order is bottom first),
 * with reordering by drag and drop or the keyboard (Alt+ArrowUp/Down on a row, or
 * its menu), visibility, remove and zoom to layer; and the "Add layers" picker.
 * A layer is one line, and opens for its style, opacity and filter (D-175). Layers can stand in groups
 * (D-174), which move, fold and are named here; a layer goes in and out by
 * moving it, or with its Group list.
 */
import { Toggle } from "@base-ui/react/toggle";
import type { Below } from "@karta/job-types/map-scene";
import type { Map as MapLibreMap } from "maplibre-gl";
import { lazy, type ReactNode, Suspense, useEffect, useId, useMemo, useState } from "react";
import {
  LuArrowDown,
  LuArrowUp,
  LuChevronDown,
  LuChevronRight,
  LuExternalLink,
  LuEye,
  LuEyeOff,
  LuFilter,
  LuFolderPlus,
  LuGripVertical,
  LuPalette,
  LuPlus,
  LuSearch,
  LuTrash2,
  LuUngroup,
  LuUpload,
  LuX,
  LuZoomIn,
} from "react-icons/lu";
import type { Layer, MapGroup, MapLayerInput, Style, StyleLayer } from "../api/types.ts";
import { canAddData } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { conditionCount } from "../layers/filters.ts";
import { LargeLayerHint } from "../layers/LargeLayerHint.tsx";
import { isLargeLive } from "../layers/largeLayer.ts";
import { cx } from "../layers/shared.tsx";
import { inlineSymbols } from "../legend/derive.ts";
import type { GetImage } from "../legend/icon.ts";
import { LegendView, Swatch } from "../legend/Legend.tsx";
import {
  ActionsMenu,
  Badge,
  Button,
  ButtonLink,
  Checkbox,
  Collapsible,
  FormDialog,
  IconButton,
  Input,
  type PageMenuItem,
  Select,
  Slider,
  Spinner,
  Tooltip,
} from "../ui/index.tsx";
import { useReorderRows } from "../ui/useReorder.ts";
import { MAX_GROUP_TITLE, MAX_MAP_GROUPS, MAX_MAP_LAYERS } from "./draft.ts";
import { draftLegend } from "./editor/draftLegend.ts";
import {
  addGroup,
  addLayers,
  allGroups,
  describePlace,
  dropItem,
  type GroupItem,
  groupOf,
  itemId,
  layersOf,
  type MapItem,
  newGroupId,
  removeGroup,
  removeLayer,
  setGroup,
  stepItem,
  updateGroup,
  updateLayer,
} from "./items.ts";
import { LayerFilterDialog } from "./LayerFilterDialog.tsx";
import { canFilter, filterAttributes, filterProblem } from "./layerFilter.ts";
import { UNSEEN_LAYER } from "./layerNames.ts";
import { chooseStyle } from "./overlay.ts";

const MapStyleEditor = lazy(() => import("./editor/MapStyleEditor.tsx"));

/** A longer legend shows this many rows until asked for all, as in the viewer. */
const LEGEND_ROWS = 12;

const NEW_GROUP_TITLE = "New group";

type Reorder = ReturnType<typeof useReorderRows<HTMLOListElement>>;

/** What the panel knows of a layer: from GET /api/layers, or the map's own copy. */
export type LayerInfo = Pick<Layer, "id" | "slug" | "title" | "geometryType" | "kind"> & {
  extent: Layer["extent"];
  /** Only from GET /api/layers: the legend shows field labels and formats (D-158). */
  attributes?: Layer["attributes"];
  geometryColumn?: Layer["geometryColumn"];
  fields?: Layer["fields"];
  /** What heads the popup and the hover label (D-158). */
  popupTitle?: Layer["popupTitle"];
  /** For the page's search box (D-134). */
  searchAttributes?: Layer["searchAttributes"];
  /** For the filter (D-175). */
  sourceType?: Layer["sourceType"];
  primaryKey?: Layer["primaryKey"];
  /** A data raster's encoding, which tells its classes from a ramp. */
  build?: Layer["build"];
  /** Only from GET /api/layers: a large live layer gets a line that says so (LargeLayerHint). */
  mode?: Layer["mode"];
  canManage?: Layer["canManage"];
  dataSize?: Layer["dataSize"];
  hasRowRules?: Layer["hasRowRules"];
};

export function MapLayersPanel({
  items,
  infoById,
  closedIds,
  saveOpens,
  allLayers,
  onChange,
  onZoomTo,
  stylesById,
  startingStyles,
  getImage,
  groupErrors = {},
  filterErrors = {},
  styleErrors = {},
  disabled = false,
  basemapHasNames = false,
  map = null,
  mapId,
  openIds,
  onOpenIds,
}: {
  mapId: string;
  /** The layers whose settings are shown; kept by the page, as the drawer closes. */
  openIds: ReadonlySet<string>;
  onOpenIds: (ids: ReadonlySet<string>) => void;
  /** A vector basemap: layers can lie under its names and buildings (D-205). */
  basemapHasNames?: boolean;
  /** The canvas, for the values and fonts that a style can use. */
  map?: MapLibreMap | null;
  /** Read-only: Base UI controls are not disabled by a surrounding fieldset (D-140). */
  disabled?: boolean;
  /** Top first. */
  items: MapItem[];
  /** Without an entry: a layer the map's owner can't read any more. */
  infoById: Map<string, LayerInfo>;
  /** The layers visitors to the public map don't see (D-170). */
  closedIds: ReadonlySet<string>;
  /** Saving the map shows visitors its closed layers again. */
  saveOpens: boolean;
  /** Every layer, for the picker; undefined while loading. */
  allLayers: Layer[] | undefined;
  /** `what` names the setting, to join quick changes into one undo step. */
  onChange: (items: MapItem[], what?: string) => void;
  onZoomTo: (layerId: string) => void;
  /** Each layer's styles, by layer id, once known; [] where they could not be loaded. */
  stylesById: Record<string, Style[]>;
  /** The style layers of layers without a style of their own, by slug, once known. */
  startingStyles: Record<string, StyleLayer[]>;
  /** The canvas's images, for icons in legends. */
  getImage: GetImage;
  /** What is wrong with a group's title, by group id. */
  groupErrors?: Record<string, string> | undefined;
  /** Why the server refused a layer's filter, by layer id. */
  filterErrors?: Record<string, string>;
  /** Why it refused a layer's style for this map, by layer id. */
  styleErrors?: Record<string, string>;
}) {
  const [picking, setPicking] = useState(false);
  const [filtering, setFiltering] = useState<string | null>(null);
  /** The layer whose style for this map is being edited (D-205). */
  const [styling, setStyling] = useState<string | null>(null);
  const groups = allGroups(items);
  const layers = layersOf(items);
  const titleOf = (id: string) => {
    const group = groups.find((entry) => entry.id === id);
    if (group) return `Group ${group.title}`;
    return infoById.get(id)?.title ?? UNSEEN_LAYER;
  };
  /** Applies a move and says where the row went; null when nothing moved. */
  const moved = (id: string, next: MapItem[] | null) => {
    if (!next) return null;
    onChange(next);
    const left = groupOf(items, id);
    return `${titleOf(id)} moved ${describePlace(next, id, left)}.`;
  };
  const reorder = useReorderRows<HTMLOListElement>({
    step: (id, by) => moved(id, stepItem(items, id, by)),
    drop: (id, targetId) => moved(id, dropItem(items, id, targetId)),
  });

  // A new group's title is selected, ready to be typed over.
  const [added, setAdded] = useState<string | null>(null);
  const { listRef } = reorder;
  useEffect(() => {
    if (!added) return;
    const title = listRef.current?.querySelector<HTMLInputElement>(
      `[data-group-title="${CSS.escape(added)}"]`,
    );
    title?.focus();
    title?.select();
    setAdded(null);
  }, [added, listRef]);

  const full = layers.length >= MAX_MAP_LAYERS;
  const groupsFull = groups.length >= MAX_MAP_GROUPS;
  const filterLayer = filtering === null ? undefined : infoById.get(filtering);

  const layerRow = (layer: MapLayerInput, group: MapGroup | null) => {
    const { layerId } = layer;
    const info = infoById.get(layerId);
    return (
      <LayerRow
        key={layerId}
        disabled={disabled}
        layer={layer}
        info={info}
        open={openIds.has(layerId)}
        onOpen={(open) => {
          const next = new Set(openIds);
          if (open) next.add(layerId);
          else next.delete(layerId);
          onOpenIds(next);
        }}
        closed={closedIds.has(layerId)}
        saveOpens={saveOpens}
        isTop={stepItem(items, layerId, -1) === null}
        isBottom={stepItem(items, layerId, 1) === null}
        reorder={reorder}
        groups={groups}
        group={group}
        onGroup={(groupId) => {
          const next = setGroup(items, layerId, groupId);
          const target = groups.find((entry) => entry.id === groupId);
          reorder.setAnnouncement(moved(layerId, next) ?? "");
          // In a folded group the row is gone: its heading takes the focus.
          reorder.keepFocus(target?.folded ? target.id : layerId);
        }}
        onChange={(change) => onChange(updateLayer(items, layerId, change))}
        onFilter={() => setFiltering(layerId)}
        onStyle={() => setStyling(layerId)}
        basemapHasNames={basemapHasNames}
        filterError={filterErrors[layerId]}
        styleError={styleErrors[layerId]}
        onRemove={() => {
          onChange(removeLayer(items, layerId));
          reorder.setAnnouncement(`${titleOf(layerId)} removed from the map.`);
        }}
        onZoomTo={() => onZoomTo(layerId)}
        styles={info ? stylesById[layerId] : undefined}
        startingStyle={startingStyles[info?.slug ?? ""]}
        getImage={getImage}
      />
    );
  };

  const styled = layers.find((layer) => layer.layerId === styling);
  const styledLayer = allLayers?.find((layer) => layer.id === styling);
  if (styled?.style && styledLayer) {
    return (
      <Suspense fallback={<Spinner label="Loading the style editor" />}>
        <MapStyleEditor
          layer={styledLayer}
          problem={styleErrors[styled.layerId]}
          spec={styled.style}
          map={map}
          getImage={getImage}
          disabled={disabled}
          onChange={(style) =>
            onChange(updateLayer(items, styled.layerId, { style }), `style:${styled.layerId}`)
          }
          onClose={() => {
            reorder.keepFocus(styled.layerId);
            setStyling(null);
          }}
        />
      </Suspense>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex gap-2">
        {layers.length > 0 && (
          <Button
            className="flex-1"
            disabled={groupsFull}
            title={groupsFull ? `A map holds at most ${MAX_MAP_GROUPS} groups.` : undefined}
            onClick={() => {
              const id = newGroupId();
              onChange(addGroup(items, { id, title: NEW_GROUP_TITLE, folded: false }));
              setAdded(id);
            }}
          >
            <LuFolderPlus className="size-4" aria-hidden />
            New group
          </Button>
        )}
        <Button
          className="flex-1"
          onClick={() => setPicking(true)}
          disabled={full}
          title={full ? `A map holds at most ${MAX_MAP_LAYERS} layers.` : undefined}
        >
          <LuPlus className="size-4" aria-hidden />
          Add layers
        </Button>
      </div>
      {items.length === 0 ? (
        <p className="rounded-md border border-dashed border-neutral-300 p-4 text-center text-sm text-neutral-600">
          No layers yet. Add layers to draw them over the basemap.
        </p>
      ) : (
        <>
          <p id="map-layers-help" className="text-xs text-neutral-500">
            The top of the list is drawn on top. Click a layer for its settings. Drag it by its
            handle, or press Alt+Up or Alt+Down on it.
            {groups.length > 0 && " Layers move in and out of open groups on the way."}
          </p>
          <ol ref={reorder.listRef} aria-label="Map layers, top first" className="space-y-1.5">
            {items.map((item, index) =>
              item.kind === "layer" ? (
                layerRow(item.layer, null)
              ) : (
                <GroupRow
                  key={itemId(item)}
                  item={item}
                  disabled={disabled}
                  error={groupErrors[item.group.id]}
                  isTop={index === 0}
                  isBottom={index === items.length - 1}
                  reorder={reorder}
                  onChange={(change) => onChange(updateGroup(items, item.group.id, change))}
                  onRemove={() => {
                    onChange(removeGroup(items, item.group.id));
                    reorder.setAnnouncement(
                      `${titleOf(item.group.id)} removed. Its layers stay on the map.`,
                    );
                    const next = item.layers[0]?.layerId ?? itemId(items[index + 1] ?? item);
                    reorder.keepFocus(next);
                  }}
                >
                  {item.layers.map((layer) => layerRow(layer, item.group))}
                </GroupRow>
              ),
            )}
          </ol>
        </>
      )}
      <p aria-live="polite" className="sr-only">
        {reorder.announcement}
      </p>
      {picking && (
        <AddLayersDialog
          mapId={mapId}
          allLayers={allLayers}
          onMap={new Set(layers.map((layer) => layer.layerId))}
          room={MAX_MAP_LAYERS - layers.length}
          onClose={() => setPicking(false)}
          onAdd={(ids) => {
            setPicking(false);
            if (ids.length === 0) return;
            onChange(addLayers(items, ids));
            reorder.setAnnouncement(
              ids.length === 1 ? "1 layer added on top." : `${ids.length} layers added on top.`,
            );
          }}
        />
      )}
      {filtering !== null && canFilter(filterLayer) && (
        <LayerFilterDialog
          layer={filterLayer}
          rule={layers.find((layer) => layer.layerId === filtering)?.filter ?? null}
          onClose={() => setFiltering(null)}
          onApply={(filter) => {
            onChange(updateLayer(items, filtering, { filter }));
            setFiltering(null);
          }}
        />
      )}
    </div>
  );
}

/** A group's heading, and its layers while it is open. */
function GroupRow({
  item: { group, layers },
  disabled,
  error,
  isTop,
  isBottom,
  reorder,
  onChange,
  onRemove,
  children,
}: {
  item: GroupItem;
  disabled: boolean;
  error: string | undefined;
  isTop: boolean;
  isBottom: boolean;
  reorder: Reorder;
  onChange: (change: Partial<MapGroup>) => void;
  onRemove: () => void;
  children: ReactNode;
}) {
  const id = useId();
  // The name for screen readers while the title is being typed.
  const title = group.title.trim() || "untitled";
  // Read-only, the fold button does nothing: show the layers.
  const open = disabled || !group.folded;
  return (
    <li
      aria-label={`Group ${title}`}
      className={cx(
        "rounded-md border bg-neutral-50 p-2",
        reorder.isDropTarget(group.id)
          ? "border-primary-500 ring-2 ring-primary-200"
          : "border-neutral-200",
        reorder.isDragging(group.id) && "opacity-50",
      )}
    >
      {/* Only the heading is the row to drag and drop on: the layers are rows of their own. */}
      <div {...reorder.rowProps(group.id)}>
        <div className="flex items-center gap-1">
          <IconButton
            label={`Reorder group ${title}`}
            {...reorder.handleProps(group.id)}
            aria-describedby="map-layers-help"
            className="cursor-grab p-1 text-neutral-400 hover:bg-transparent hover:text-neutral-700"
          >
            <LuGripVertical className="size-4" aria-hidden />
          </IconButton>
          <IconButton
            className="p-1"
            label={`${group.folded ? "Unfold" : "Fold"} group ${title}`}
            aria-expanded={open}
            aria-controls={`${id}-layers`}
            onClick={() => onChange({ folded: !group.folded })}
          >
            {open ? (
              <LuChevronDown className="size-4" aria-hidden />
            ) : (
              <LuChevronRight className="size-4" aria-hidden />
            )}
          </IconButton>
          <Input
            data-group-title={group.id}
            aria-label={`Title of group ${title}`}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? `${id}-error` : undefined}
            disabled={disabled}
            maxLength={MAX_GROUP_TITLE}
            value={group.title}
            onChange={(event) => onChange({ title: event.target.value })}
            className="h-7! min-w-0 flex-1 py-0.5! font-medium"
          />
          {!disabled && (
            <ActionsMenu
              compact
              label={`Actions for group ${title}`}
              items={[
                ...moveItems(isTop, isBottom, (by) => reorder.step(group.id, by)),
                {
                  label: "Ungroup",
                  hint: "Its layers stay on the map.",
                  icon: <LuUngroup className="size-4" aria-hidden />,
                  onSelect: onRemove,
                },
              ]}
            />
          )}
        </div>
        {error && (
          <p id={`${id}-error`} className="mt-1 pl-14 text-xs text-red-600">
            {error}
          </p>
        )}
        {layers.length === 0 ? (
          <p className="mt-1 pl-14 text-xs text-neutral-500">
            Empty: drag a layer here, or choose this group on a layer. Empty groups aren't saved.
          </p>
        ) : (
          group.folded && (
            <p className="mt-1 pl-14 text-xs text-neutral-500">
              {layers.length === 1 ? "1 layer" : `${layers.length} layers`}. The map opens with this
              group folded.
            </p>
          )
        )}
      </div>
      <ol
        id={`${id}-layers`}
        aria-label={`Layers in group ${title}, top first`}
        hidden={!open || layers.length === 0}
        className="mt-1.5 space-y-1.5"
      >
        {children}
      </ol>
    </li>
  );
}

function moveItems(isTop: boolean, isBottom: boolean, step: (by: -1 | 1) => void): PageMenuItem[] {
  return [
    {
      label: "Move up",
      icon: <LuArrowUp className="size-4" aria-hidden />,
      disabled: isTop,
      onSelect: () => step(-1),
    },
    {
      label: "Move down",
      icon: <LuArrowDown className="size-4" aria-hidden />,
      disabled: isBottom,
      onSelect: () => step(1),
    },
  ];
}

/** Among the ids of styles, the map's own (D-205). */
const OWN_STYLE = "own";

function LayerRow({
  layer,
  info,
  open: chosenOpen,
  onOpen,
  closed,
  saveOpens,
  isTop,
  isBottom,
  reorder,
  groups,
  group,
  onGroup,
  onChange,
  onFilter,
  onStyle,
  basemapHasNames,
  filterError,
  styleError,
  onRemove,
  onZoomTo,
  styles,
  startingStyle,
  getImage,
  disabled,
}: {
  disabled: boolean;
  layer: MapLayerInput;
  info: LayerInfo | undefined;
  /** Its settings are shown. */
  open: boolean;
  onOpen: (open: boolean) => void;
  closed: boolean;
  saveOpens: boolean;
  isTop: boolean;
  isBottom: boolean;
  reorder: Reorder;
  /** The map's groups; without any, the row doesn't offer them. */
  groups: readonly MapGroup[];
  /** The one the layer is in. */
  group: MapGroup | null;
  onGroup: (groupId: string | null) => void;
  onChange: (change: Partial<Omit<MapLayerInput, "layerId" | "groupId">>) => void;
  /** Opens the filter. */
  onFilter: () => void;
  /** Opens the map's own style. */
  onStyle: () => void;
  basemapHasNames: boolean;
  /** Why the server refused the filter. */
  filterError: string | undefined;
  styleError: string | undefined;
  onRemove: () => void;
  onZoomTo: () => void;
  /** The layer's styles; undefined while not known. */
  styles: Style[] | undefined;
  startingStyle: StyleLayer[] | undefined;
  getImage: GetImage;
}) {
  const id = useId();
  const title = info?.title ?? UNSEEN_LAYER;

  const defaultStyle = styles?.find((style) => style.isDefault);
  const percent = Math.round(layer.opacity * 100);
  const setPercent = (value: number) => {
    if (!Number.isFinite(value)) return;
    onChange({ opacity: Math.min(100, Math.max(0, Math.round(value))) / 100 });
  };

  const { styleId, style: own, opacity } = layer;
  // What it draws now; a style of this map's own has its button beside the choice.
  const chosen = styleId ?? defaultStyle?.id;
  const stylePage =
    info?.canManage && !own && `/layers/${info.id}/styles${chosen ? `/${chosen}` : ""}`;
  const legend = useMemo(() => {
    if (!styles) return null;
    return draftLegend({ styleId, style: own, opacity }, styles, startingStyle, info);
  }, [styles, styleId, own, opacity, startingStyle, info]);
  const conditions =
    layer.filter && info ? conditionCount(layer.filter, filterAttributes(info)) : 0;
  const filterNote = filterError ?? (info && layer.filter && filterProblem(layer.filter, info));

  // A lone swatch goes beside the title, as in the viewer.
  const swatch = legend && inlineSymbols(legend);
  // Read-only, the button does nothing: show the settings.
  const open = info !== undefined && (disabled || chosenOpen);
  const notes = [layer.filter && "Filtered", own && "Own style"].filter(Boolean).join(", ");

  return (
    <li
      aria-label={title}
      {...reorder.rowProps(layer.layerId)}
      className={cx(
        "rounded-md border bg-surface px-2 py-1",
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
        {info ? (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={open ? `${id}-settings` : undefined}
            aria-description={notes || undefined}
            title={title}
            onClick={() => onOpen(!open)}
            className="flex min-w-0 flex-1 items-center gap-1.5 rounded py-1 pl-1 text-left focus-visible:outline-2 focus-visible:outline-primary-600"
          >
            <span
              className={cx(
                "min-w-0 flex-1 truncate font-medium",
                !layer.visible && "text-neutral-500",
              )}
            >
              {title}
            </span>
            {!open && layer.filter && (
              <LuFilter className="size-3.5 shrink-0 text-neutral-400" aria-hidden />
            )}
            {!open && own && (
              <LuPalette className="size-3.5 shrink-0 text-neutral-400" aria-hidden />
            )}
            {open ? (
              <LuChevronDown className="size-4 shrink-0 text-neutral-500" aria-hidden />
            ) : (
              <LuChevronRight className="size-4 shrink-0 text-neutral-500" aria-hidden />
            )}
          </button>
        ) : (
          <span className="min-w-0 flex-1 truncate py-1 pl-1 font-medium" title={title}>
            {title}
          </span>
        )}
        {!disabled && (
          <ActionsMenu
            compact
            label={`Actions for ${title}`}
            items={[
              {
                label: "Zoom to layer",
                icon: <LuZoomIn className="size-4" aria-hidden />,
                disabled: !info?.extent,
                onSelect: onZoomTo,
              },
              ...moveItems(isTop, isBottom, (by) => reorder.step(layer.layerId, by)),
              {
                label: "Remove from map",
                icon: <LuTrash2 className="size-4" aria-hidden />,
                danger: true,
                onSelect: onRemove,
              },
            ]}
          />
        )}
      </div>
      {closed && (
        <p className="mb-1 pl-7 text-xs text-amber-800">
          Visitors no longer see this layer.
          {saveOpens && " Saving the map shows it to them again."}
        </p>
      )}
      {info && !disabled && isLargeLive(info) && <LargeLayerHint layer={info} variant="line" />}
      {styleError && <p className="mb-1 pl-7 text-xs text-red-700">{styleError}</p>}
      {filterNote && (
        <p id={`${id}-filter`} className="mb-1 pl-7 text-xs text-red-700">
          {filterNote}
        </p>
      )}
      {open && (
        <div id={`${id}-settings`} className="mt-1 grid gap-2 pb-1.5 pl-7">
          <div className="flex items-center gap-2">
            <label htmlFor={`${id}-style`} className="w-14 shrink-0 text-xs text-neutral-600">
              Style
            </label>
            <Select
              id={`${id}-style`}
              aria-label={`Style of ${title}`}
              disabled={disabled}
              className="min-w-0 flex-1"
              value={own ? OWN_STYLE : (layer.styleId ?? "")}
              onValueChange={(next) => {
                if (next !== OWN_STYLE) return onChange({ styleId: next || null, style: null });
                // Starts as what the map draws now.
                const spec =
                  chooseStyle(styles ?? [], layer.styleId)?.spec ??
                  (startingStyle && { layers: startingStyle });
                if (!spec) return;
                onChange({ style: spec });
                onStyle();
              }}
              options={[
                { value: "", label: defaultStyle ? `Default (${defaultStyle.name})` : "Default" },
                ...(styles ?? []).map((style) => ({ value: style.id, label: style.name })),
                // A chosen style not (yet) in the list stays selectable.
                ...(layer.styleId && styles && !styles.some((style) => style.id === layer.styleId)
                  ? [{ value: layer.styleId, label: "Unknown style" }]
                  : []),
                ...(own || styles?.length || startingStyle
                  ? [{ value: OWN_STYLE, label: "For this map only" }]
                  : []),
              ]}
            />
            {own && (
              <IconButton
                className="p-1"
                label={`Edit the style of ${title}`}
                disabled={disabled}
                onClick={onStyle}
              >
                <LuPalette className="size-4" aria-hidden />
              </IconButton>
            )}
          </div>
          {stylePage && (
            // In a tab of its own: what is unsaved here stays.
            <a
              href={stylePage}
              target="_blank"
              rel="noreferrer"
              className="ml-16 inline-flex items-center gap-1 justify-self-start text-xs text-link hover:underline"
            >
              Edit this style, for all maps
              <LuExternalLink className="size-3" aria-hidden />
              <span className="sr-only">({title}, opens in a new tab)</span>
            </a>
          )}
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
            <span
              className="w-11 shrink-0 text-right text-xs text-neutral-600 tabular-nums"
              aria-hidden
            >
              {percent} %
            </span>
          </div>
          {(basemapHasNames || layer.below) && (
            <div className="flex items-center gap-2">
              <label htmlFor={`${id}-below`} className="w-14 shrink-0 text-xs text-neutral-600">
                Drawn
              </label>
              <Select
                id={`${id}-below`}
                aria-label={`Where ${title} is drawn`}
                disabled={disabled}
                className="min-w-0 flex-1"
                value={layer.below ?? ""}
                onValueChange={(next) => onChange({ below: (next || null) as Below | null })}
                options={[
                  { value: "", label: "Above the basemap" },
                  { value: "names", label: "Under its names" },
                  { value: "buildings", label: "Under its buildings and names" },
                ]}
              />
            </div>
          )}
          {groups.length > 0 && (
            <div className="flex items-center gap-2">
              <label htmlFor={`${id}-group`} className="w-14 shrink-0 text-xs text-neutral-600">
                Group
              </label>
              <Select
                id={`${id}-group`}
                aria-label={`Group of ${title}`}
                disabled={disabled}
                className="min-w-0 flex-1"
                value={group?.id ?? ""}
                onValueChange={(next) => onGroup(next || null)}
                options={[
                  { value: "", label: "No group" },
                  ...groups.map((entry) => ({
                    value: entry.id,
                    label: entry.title.trim() || "Untitled group",
                  })),
                ]}
              />
            </div>
          )}
          {(layer.filter || canFilter(info)) && (
            <div className="flex items-center gap-2">
              <span className="w-14 shrink-0 text-xs text-neutral-600" aria-hidden>
                Filter
              </span>
              <Button
                className="min-w-0 flex-1"
                aria-label={
                  conditions === 0
                    ? `Filter ${title}`
                    : `Filter ${title}: ${conditions === 1 ? "1 condition" : `${conditions} conditions`}`
                }
                aria-describedby={filterNote ? `${id}-filter` : undefined}
                disabled={disabled || !canFilter(info)}
                onClick={onFilter}
              >
                <LuFilter className="size-4" aria-hidden />
                {conditions === 0
                  ? "All rows"
                  : conditions === 1
                    ? "1 condition"
                    : `${conditions} conditions`}
              </Button>
              {layer.filter && (
                <IconButton
                  className="p-1"
                  label={`Remove the filter of ${title}`}
                  disabled={disabled}
                  onClick={() => onChange({ filter: null })}
                >
                  <LuX className="size-3.5" aria-hidden />
                </IconButton>
              )}
            </div>
          )}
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

function AddLayersDialog({
  mapId,
  allLayers,
  onMap,
  room,
  onClose,
  onAdd,
}: {
  mapId: string;
  allLayers: Layer[] | undefined;
  onMap: Set<string>;
  room: number;
  onClose: () => void;
  onAdd: (layerIds: string[]) => void;
}) {
  const canUpload = canAddData(useCurrentUser());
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
      {canUpload && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-neutral-200 pt-3">
          <p className="text-sm text-neutral-600">Is your data not here yet?</p>
          <ButtonLink href={`/layers/new?source=upload&map=${encodeURIComponent(mapId)}`}>
            <LuUpload className="size-4" aria-hidden />
            Upload data
          </ButtonLink>
        </div>
      )}
      {tooMany && (
        <p className="text-xs text-red-600">
          A map holds at most {MAX_MAP_LAYERS} layers: choose {room} or fewer.
        </p>
      )}
    </FormDialog>
  );
}
