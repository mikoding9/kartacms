/**
 * Layer detail › Data (/layers/:id/data, D-090, D-153): the rows behind a feature
 * layer beside its map. The table is on the left (FeatureTable, TanStack), the
 * map on the right; a handle between them sets the split and the map can be
 * hidden, both kept per browser. On narrow screens the map comes first.
 *
 * Rows come from the item API with the session, 50 at a time by cursor, loading
 * more as the table scrolls. The filters are chips (FilterBar) that make one rule
 * (D-163), which the rows, the count and the export share; "Only rows in the map
 * view" adds the map's box (`bbox`). A header sorts by its column where the page
 * says that is cheap (D-164). The count is PostgreSQL's estimate until "Count
 * rows" asks for the exact one.
 *
 * Table and map are linked: a selected row is outlined on the map and zoomed to,
 * its box at once, then its real geometry from `GET …/items/:fid` (D-129); a
 * hovered row gets a light outline; a feature clicked on the map is selected
 * in the table, without moving the camera. The selected feature shows under both,
 * across the page (FeaturePanel), and the page scrolls so that table and map fill
 * it from the top (D-198).
 *
 * Editing (D-125, D-129), when `layer.canEdit`: Edit in the panel (or E), on a
 * row that is `editable` (D-166), and "Add feature" open the feature form in
 * its place and put the map in edit mode (EditableMap, terra-draw loaded only then). The item being edited is the
 * one fetched when editing began, so a refetch cannot swap it under the form.
 * After a save the rows, the layer and the map's tiles are loaded again, and a
 * note says when the tiles show the change for the mode.
 *
 * What an edit may do is `layer.editing` (D-192): a registered table takes changes to
 * existing features only, and not always to their shape.
 *
 * `?draw=1` opens with a new feature to draw: where a layer that starts empty lands
 * (D-179). Photos and files (D-186) show in the panel and are changed under the form; the
 * queue that sends them is this tab's, so it goes on when either closes. A field change that ends meanwhile (D-178) loads the rows and the map
 * again; filters, sorting and an open form follow a rename.
 *
 * Below the rows is what goes with changing them (D-198): the lock of a registered
 * table or the photos and files of an uploaded layer, and the edit history. A restore
 * there shows in the rows and on the map, and a save shows in the history.
 */
import {
  type KeyboardEvent,
  lazy,
  type PointerEvent,
  type RefObject,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { LuLoaderCircle, LuMap, LuPlus, LuRows3, LuRows4 } from "react-icons/lu";
import useSWR, { useSWRConfig } from "swr";
import useSWRInfinite from "swr/infinite";
import { Link, useLocation, useSearch } from "wouter";
import { ApiError, api } from "../api/client.ts";
import type {
  CurrentUser,
  EditBlock,
  Geometry,
  Item,
  ItemAnswer,
  ItemCount,
  ItemPage,
  Layer,
  LayerMode,
} from "../api/types.ts";
import { FeatureFiles } from "../attachments/FeatureFiles.tsx";
import { FilesEditor } from "../attachments/FilesEditor.tsx";
import { changeLists, withAttachment } from "../attachments/list.ts";
import { SendingElsewhere, useUnsentFiles } from "../attachments/SendingElsewhere.tsx";
import { createSendQueue, type Target } from "../attachments/sendQueue.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { ExportButton } from "../exports/ExportButton.tsx";
import { layerExportable } from "../exports/formats.ts";
import { fieldViews } from "../fields/layerFields.ts";
import type { EditSession } from "../map/EditableMap.tsx";
import { drawModes, geometryBBox, geometryFamily } from "../map/editing.ts";
import type { BBox, HighlightTarget } from "../map/highlight.ts";
import {
  Alert,
  Button,
  ColumnMenu,
  ConfirmDialog,
  CopyField,
  Spinner,
  Switch,
  TableSkeleton,
  Toggle,
  ToggleGroup,
  Tooltip,
  useHiddenColumns,
} from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { useUnsavedChangesGuard } from "../ui/useUnsavedChangesGuard.tsx";
import { AttachmentsSection } from "./AttachmentsSection.tsx";
import { canHaveAttachments } from "./attachmentSummary.ts";
import { isReplaceable } from "./DataSourceSection.tsx";
import {
  clampSplit,
  SPLIT_DEFAULT,
  SPLIT_MAX,
  SPLIT_MIN,
  useColumnWidths,
  useDensity,
  useMapShown,
  useSplit,
} from "./dataPrefs.ts";
import { EditHistory } from "./EditHistory.tsx";
import { EditingSection } from "./EditingSection.tsx";
import { editHistoryKey, featureHistoryKey, restoredMessage, tilesNote } from "./edits.ts";
import { FeatureForm, type SavedAction, type SavedResult } from "./FeatureForm.tsx";
import { FeatureHistory } from "./FeatureHistory.tsx";
import { FeaturePanel } from "./FeaturePanel.tsx";
import { type FeatureRow, FeatureTable } from "./FeatureTable.tsx";
import { FilterBar } from "./FilterBar.tsx";
import { useFieldChanges, useFollowRename } from "./fieldChanges.ts";
import { displayAttributes, distinctLabel } from "./fieldText.ts";
import { type Filters, filterRule, NO_FILTERS, renameInFilters, withoutChip } from "./filters.ts";
import { layerRules } from "./formRules.ts";
import { countUrl, itemsUrl, nextSort, type RowQuery, type Sort, type ViewBox } from "./items.ts";
import { Card, cx, useReloadLayerData } from "./shared.tsx";
import { EDITING_ANCHOR, isRegisteredTable } from "./tableEditing.ts";

// MapLibre is most of the bundle: load it only where a map is shown.
const EditableMap = lazy(() =>
  import("../map/EditableMap.tsx").then((module) => ({ default: module.EditableMap })),
);

/** How long typing in a filter settles before the rows are fetched again. */
export const FILTER_DELAY_MS = 400;

const toMessage = (error: unknown) =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

export const itemUrl = (layerId: string, id: string | number) =>
  `/api/layers/${encodeURIComponent(layerId)}/items/${encodeURIComponent(String(id))}`;

/**
 * Why the selected feature can't be edited (D-125, D-166), or null: it can, or it
 * is not known yet. Being unable to edit any row comes before the row itself.
 */
export function readOnlyReason(
  layer: Pick<Layer, "canEdit" | "editBlock" | "hasRecipe">,
  user: Pick<CurrentUser, "abilities">,
  editable: boolean | undefined,
): string | null {
  const mayEdit = can(user, "edit_features");
  if (layer.hasRecipe) {
    return EDIT_BLOCK_REASON.has_recipe;
  }
  // A lock is worth telling only to whoever could edit without it.
  const { editBlock } = layer;
  if (editBlock && (mayEdit || (editBlock !== "locked" && editBlock !== "paused"))) {
    return EDIT_BLOCK_REASON[editBlock];
  }
  if (layer.canEdit !== true) {
    return mayEdit
      ? "Read-only: none of your teams may edit this layer."
      : "Read-only: editing needs the Editor role or above.";
  }
  return editable === false ? "Read-only: your teams may read this row, but not edit it." : null;
}

const EDIT_BLOCK_REASON: Record<EditBlock, string> = {
  not_upload: "Read-only: this layer has no features to edit.",
  no_feature_id: "Read-only: the layer's rows have no id.",
  replace_active: "Read-only while the layer's data is being replaced.",
  locked: "Read-only: changes to this table are locked. An admin can allow them.",
  has_recipe: "Read-only: this layer is made from other layers. Edit those, and make it again.",
  paused: "Read-only for now: editing this table is paused. An admin can see why.",
};

/** The reason, and for an admin the way to what decides it. */
function ReadOnlyLine({
  layer,
  user,
  reason,
}: {
  layer: Pick<Layer, "id" | "editBlock">;
  user: Pick<CurrentUser, "abilities">;
  reason: string;
}) {
  const decides = layer.editBlock === "locked" || layer.editBlock === "paused";
  if (!decides || !can(user, "administer")) return reason;
  return (
    <>
      {layer.editBlock === "locked"
        ? "Read-only: changes to this table are locked."
        : "Read-only for now: editing this table is paused."}{" "}
      <a href={`#${EDITING_ANCHOR}`} className="link-inline">
        Open Editing
      </a>
    </>
  );
}

/** What the panel says after a save: when the map shows it depends on the mode (D-126). */
export function savedMessage(action: SavedAction, mode: LayerMode): string {
  return `${action === "delete" ? "Deleted." : "Saved."} ${tilesNote(mode)}`.trim();
}

interface Selection {
  key: string;
  id: string | number | null;
  bbox: BBox | null;
  /** false: a feature clicked on the map, which is in view already. */
  fit: boolean;
  /** Raised by "Zoom to feature" to zoom again. */
  focus: number;
}

/** The feature being edited: a new one, or an item frozen when editing began. */
type Editing =
  | { kind: "new"; version: number }
  | {
      kind: "item";
      id: string | number;
      item: Item | null;
      data?: string | undefined;
      version: number;
      /** Opened with "Add photos": the form starts at its files. */
      toFiles?: boolean;
    };

const keyOf = (id: string | number) => `id:${id}`;

export function DataTab({ layer, canManage }: { layer: Layer; canManage: boolean }) {
  const [draft, setDraft] = useState<Filters>(NO_FILTERS);
  const [applied, setApplied] = useState<Filters>(NO_FILTERS);
  const [wantedSort, setSort] = useState<Sort | null>(null);
  const [inView, setInView] = useState(false);
  const [view, setView] = useState<ViewBox | null>(null);
  const [selected, setSelected] = useState<Selection | null>(null);
  const [hover, setHover] = useState<BBox | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  // Cancelling a new feature that has files waiting for it asks first.
  const [askCancel, setAskCancel] = useState(false);
  const [drawn, setDrawn] = useState<{ key: string; geometry: Geometry | null } | null>(null);
  const [tilesVersion, setTilesVersion] = useState(0);
  const [mapVersion, setMapVersion] = useState(0);
  const versionRef = useRef(0);
  const user = useCurrentUser();
  const { mutate } = useSWRConfig();

  // Files on their way to features (D-186). Leaving the tab ends it, so that asks first.
  const [queue] = useState(() =>
    createSendQueue({
      layerId: layer.id,
      onSent: (target, attachment) =>
        changeLists(mutate, layer.id, target, withAttachment(attachment)),
    }),
  );
  useEffect(() => () => queue.cancelAll(), [queue]);
  const unsent = useUnsentFiles(queue);
  const { dialog: leaveDialog } = useUnsavedChangesGuard(
    unsent !== null,
    unsent === "held"
      ? "The photos and files of the new feature aren't sent yet. They are lost if you leave."
      : "Photos and files are still being sent. Those that aren't done are lost if you leave.",
  );
  const reloadLayerData = useReloadLayerData(layer);

  useFollowRename(layer, (from, to) => {
    setDraft((current) => renameInFilters(current, from, to));
    setApplied((current) => renameInFilters(current, from, to));
    setSort((current) => (current?.attr === from ? { ...current, attr: to } : current));
  });
  const sort =
    wantedSort && layer.attributes.some((attribute) => attribute.name === wantedSort.attr)
      ? wantedSort
      : null;

  const [split, setSplit] = useSplit();
  const [mapShown, setMapShown] = useMapShown();
  const [density, setDensity] = useDensity();
  const [widths, setWidths] = useColumnWidths(layer.id);
  const [hidden, toggleColumn] = useHiddenColumns(`data.${layer.id}`);
  // Editing draws on the map, so it is shown while a feature is edited.
  const showMap = mapShown || editing !== null;

  // Typing settles before the rows are fetched again.
  useEffect(() => {
    const timer = setTimeout(() => setApplied(draft), FILTER_DELAY_MS);
    return () => clearTimeout(timer);
  }, [draft]);

  const filterable = useMemo(() => displayAttributes(layer, null), [layer]);
  const checked = useMemo(() => filterRule(draft, filterable), [draft, filterable]);
  // The rows, the count and the export all use this rule.
  const rule = useMemo(() => filterRule(applied, filterable).rule, [applied, filterable]);

  const bbox = showMap && inView ? view : null;

  // The rows that break a field's rule (D-180), for whoever may edit them.
  const [wantsBroken, setWantsBroken] = useState(false);
  const hasRules = useMemo(
    () => layer.canEdit === true && layerRules(layer, layer.effectiveFeatureId ?? null).size > 0,
    [layer],
  );
  const broken = hasRules && wantsBroken;
  const { data: brokenCount, error: brokenError } = useSWR<ItemCount, ApiError>(
    broken ? countUrl(layer.id, { rule, bbox, broken }) : null,
  );
  const {
    data: pages,
    error,
    isLoading,
    isValidating,
    size,
    setSize,
    mutate: reloadRows,
  } = useSWRInfinite<ItemPage, ApiError>(
    (index, previous: ItemPage | null) => {
      if (index === 0) return itemsUrl(layer.id, { rule, bbox, sort, broken });
      return previous?.next
        ? itemsUrl(layer.id, { rule, bbox, sort, broken }, previous.next)
        : null;
    },
    { keepPreviousData: true, revalidateFirstPage: false },
  );

  // The rows and the map's style name the fields: both again once one has changed (D-178).
  const { version: fieldsVersion } = useFieldChanges(layer.id);
  const loadedVersion = useRef(fieldsVersion);
  const isEditing = editing !== null;
  useEffect(() => {
    if (loadedVersion.current === fieldsVersion) return;
    loadedVersion.current = fieldsVersion;
    void reloadRows();
    // A new map would lose what is being drawn; then only its tiles are loaded again.
    if (isEditing) setTilesVersion((current) => current + 1);
    else setMapVersion((current) => current + 1);
  }, [fieldsVersion, isEditing, reloadRows]);

  const first = pages?.[0];
  const featureId = first ? first.featureId : (layer.effectiveFeatureId ?? null);
  // Stable between renders, so hovering a row does not rebuild the table's cells.
  const columns = useMemo(() => displayAttributes(layer, featureId), [layer, featureId]);
  const fields = useMemo(() => fieldViews(layer), [layer]);
  const rows = useMemo<FeatureRow[]>(() => {
    const all = (pages ?? []).flatMap((page) => page.items);
    return all.map((row, index) => ({
      key: row.id !== null ? keyOf(row.id) : `row:${index}`,
      index,
      row,
    }));
  }, [pages]);
  const hasMore = !!pages?.at(-1)?.next;
  const loadingMore = isValidating && pages !== undefined && size > pages.length;
  const loadMore = () => {
    if (hasMore && !loadingMore) void setSize(size + 1);
  };

  // A removed chip applies at once; what is still being typed in another settles as usual.
  const removeFilter = (id: string) => {
    setDraft((current) => withoutChip(current, id));
    setApplied((current) => withoutChip(current, id));
  };

  const toggleShown = (name: string, visible: boolean) => {
    // A hidden column has no header to take its sorting away with.
    if (!visible && sort?.attr === name) setSort(null);
    toggleColumn(name, visible);
  };

  // Selection: from the table, the keyboard or the map.
  const selectRow = (feature: FeatureRow) =>
    setSelected({
      key: feature.key,
      id: feature.row.id,
      bbox: feature.row.bbox,
      fit: true,
      focus: 0,
    });
  const selectedRow = rows.find((feature) => feature.key === selected?.key)?.row ?? null;

  const onFeatureClick = ({
    id,
    properties,
  }: {
    id: string | number | undefined;
    properties: Record<string, unknown>;
  }) => {
    if (editing) return;
    const value = id ?? (featureId ? properties[featureId] : undefined);
    if (typeof value !== "string" && typeof value !== "number") {
      toast.info(
        "This layer's rows have no id, so a feature on the map cannot be found in the table.",
      );
      return;
    }
    const row = rows.find((feature) => feature.key === keyOf(value))?.row;
    setSelected({
      key: keyOf(value),
      id: row?.id ?? value,
      bbox: row?.bbox ?? null,
      fit: false,
      focus: 0,
    });
  };

  // The selected row's real geometry (D-129); its box shows until it arrives.
  const { data: selectedItem, error: selectedError } = useSWR<ItemAnswer, ApiError>(
    selected?.id != null ? itemUrl(layer.id, selected.id) : null,
  );
  const selectedFeature =
    selectedItem && selected && String(selectedItem.item.id) === String(selected.id)
      ? selectedItem.item
      : null;
  const hasFiles = canHaveAttachments(layer) && layer.attachments?.enabled === true;
  /** The feature with the data its id is of; null where photos and files are off. */
  const targetOf = (id: string | number, data: string | undefined): Target | null =>
    hasFiles && data !== undefined ? { id, data } : null;
  const selectedTarget = selectedFeature ? targetOf(selectedFeature.id, selectedItem?.data) : null;
  const highlight = useMemo<HighlightTarget | null>(() => {
    if (!selected) return null;
    const geometry = selectedFeature?.geometry ?? null;
    return {
      bbox: selected.bbox ?? geometryBBox(geometry),
      geometry,
      fit: selected.fit,
      focus: selected.focus,
      feature: selected.id == null ? null : { id: selected.id, field: featureId },
    };
  }, [selected, selectedFeature, featureId]);

  // Editing (D-125): only for editors, and only on a layer with a geometry to draw.
  const canEdit = layer.canEdit === true;
  const family = geometryFamily(layer.geometryType);
  const canAdd = canEdit && layer.editing?.add === true && drawModes(family).length > 0;
  const canReshape = layer.editing?.shape !== false;
  // The item is newer than the row; neither is known yet for a feature just clicked on the map.
  const rowEditable = selectedFeature?.editable ?? selectedRow?.editable;
  const openEdit = (toFiles: boolean) => {
    if (!canEdit || rowEditable !== true || editing || selected?.id == null) return;
    versionRef.current += 1;
    setEditing({ kind: "item", id: selected.id, item: null, version: versionRef.current, toFiles });
  };
  const startEdit = () => openEdit(false);
  const startNew = () => {
    setSelected(null);
    versionRef.current += 1;
    setEditing({ kind: "new", version: versionRef.current });
  };
  const heldFiles = () => queue.items().some((item) => item.status === "held");
  const stopEdit = () => {
    // Files for a feature that is never saved.
    queue.cancelFor(null);
    setAskCancel(false);
    setEditing(null);
    setDrawn(null);
  };

  // ?draw=1: start with a new feature, once.
  const [, navigate] = useLocation();
  const wantsToDraw = new URLSearchParams(useSearch()).get("draw") === "1";
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, for the address it opened with.
  useEffect(() => {
    if (!wantsToDraw) return;
    if (canAdd && !editing) startNew();
    navigate(`/layers/${layer.id}/data`, { replace: true });
  }, [wantsToDraw]);

  const move = (delta: number) => {
    if (editing || rows.length === 0) return;
    const at = rows.findIndex((feature) => feature.key === selected?.key);
    const last = rows.length - 1;
    let next: number;
    if (delta === Infinity) next = last;
    else if (delta === -Infinity) next = 0;
    else if (at < 0) next = delta > 0 ? 0 : last;
    else next = Math.min(last, Math.max(0, at + delta));
    const target = rows[next];
    if (target) selectRow(target);
    if (next >= last - 2) loadMore();
  };

  // Freeze the item when it arrives, so a refetch does not replace it under the form.
  const { data: editData, error: editError } = useSWR<ItemAnswer, ApiError>(
    editing?.kind === "item" && !editing.item ? itemUrl(layer.id, editing.id) : null,
  );
  useEffect(() => {
    if (editing?.kind !== "item" || editing.item || !editData) return;
    if (String(editData.item.id) !== String(editing.id)) return;
    setEditing({ ...editing, item: editData.item, data: editData.data });
  }, [editing, editData]);

  const editItem = editing?.kind === "item" ? editing.item : null;
  const sessionKey =
    editing === null
      ? null
      : editing.kind === "new"
        ? `new:${editing.version}`
        : editItem
          ? `item:${editing.id}:${editItem.etag}:${editing.version}`
          : null;
  const geometry =
    drawn && drawn.key === sessionKey ? drawn.geometry : (editItem?.geometry ?? null);
  // Not once the shape turned read-only under the form: then it is left out of the save.
  const geometryChanged = canReshape && drawn !== null && drawn.key === sessionKey;
  const sessionKeyRef = useRef(sessionKey);
  sessionKeyRef.current = sessionKey;

  // biome-ignore lint/correctness/useExhaustiveDependencies: the key names the item and version.
  const session = useMemo<EditSession | null>(
    () =>
      sessionKey === null || !canReshape
        ? null
        : {
            key: sessionKey,
            geometryType: layer.geometryType,
            geometry: editItem?.geometry ?? null,
            draw: editing?.kind === "new",
            onChange: (next, changed) => {
              const key = sessionKeyRef.current;
              // Undone back to the start: there is no new geometry to save.
              if (key) setDrawn(changed ? { key, geometry: next } : null);
            },
          },
    [sessionKey, canReshape],
  );

  const editTarget = editItem
    ? targetOf(editItem.id, editing?.kind === "item" ? editing.data : undefined)
    : null;

  /** The data was replaced under an open feature: everything again, without the old one's files. */
  const reloadFeature = async (target: Target | null) => {
    if (target) queue.cancelFor(target);
    stopEdit();
    setTilesVersion((current) => current + 1);
    await Promise.all([reloadLayerData(), reloadRows()]);
  };

  const onSaved = async (result: SavedResult) => {
    if (result.action === "insert" && result.item) {
      const target = targetOf(result.item.id, result.data);
      if (target) queue.release(target);
      else if (heldFiles()) {
        toast.error("Photos and files were turned off for this layer, so yours were not added.");
      }
    } else if (result.action === "delete" && editTarget) queue.cancelFor(editTarget);
    stopEdit();
    toast.success(savedMessage(result.action, layer.mode));
    await showSaved(result);
  };

  /** The rows, what the layer says of them, and its edit history. */
  const reloadShown = async () => {
    setTilesVersion((current) => current + 1);
    await Promise.all([
      reloadRows(),
      mutate(`/api/layers/${encodeURIComponent(layer.id)}`),
      mutate(editHistoryKey(layer.id)),
      broken && mutate(countUrl(layer.id, { rule, bbox, broken })),
    ]);
  };

  /** After an edit or a restore: the feature as it is now, in the table and on the map. */
  const showSaved = async (result: { item: Item | null; data?: string | undefined }) => {
    if (result.item) {
      const { item, data } = result;
      void mutate(itemUrl(layer.id, item.id), { item, data }, { revalidate: false });
      // A restore brings its photos and files back too.
      const target = targetOf(item.id, data);
      if (target) changeLists(mutate, layer.id, target, (list) => list);
      void mutate(featureHistoryKey(layer.id, item.id));
      setSelected({
        key: keyOf(item.id),
        id: item.id,
        bbox: geometryBBox(item.geometry),
        fit: true,
        focus: 0,
      });
    } else {
      setSelected(null);
    }
    await reloadShown();
  };

  const loadVersion = (item: Item) => {
    versionRef.current += 1;
    setDrawn(null);
    const data = editing?.kind === "item" ? editing.data : undefined;
    setEditing({ kind: "item", id: item.id, item, data, version: versionRef.current });
  };

  const filtered = rule !== null || bbox !== null || broken;
  const reason = readOnlyReason(layer, user, rowEditable);
  const hideable = columns.filter((column) => column.name !== featureId);
  const panel =
    selected && !editing ? (
      <FeaturePanel
        feature={{
          id: selected.id,
          properties: selectedFeature?.properties ?? selectedRow?.properties ?? null,
          geometryType: selectedRow?.geometryType ?? null,
          geometry: selectedFeature?.geometry ?? null,
          loading: selected.id !== null && !selectedFeature && !selectedError,
          error:
            selectedError && !selectedRow
              ? `The feature could not be loaded: ${selectedError.message}`
              : null,
        }}
        attributes={columns}
        fields={fields}
        featureId={featureId}
        canEdit={canEdit && rowEditable === true}
        readOnly={reason && <ReadOnlyLine layer={layer} user={user} reason={reason} />}
        onEdit={startEdit}
        onZoom={
          showMap && highlight?.bbox
            ? () => setSelected({ ...selected, fit: true, focus: selected.focus + 1 })
            : null
        }
        onClose={() => setSelected(null)}
        files={
          selectedTarget && (
            <FeatureFiles
              key={`${selectedTarget.data}:${selectedTarget.id}`}
              layerId={layer.id}
              target={selectedTarget}
              queue={queue}
              canEdit={canEdit && rowEditable === true}
              onAdd={() => openEdit(true)}
            />
          )
        }
        history={
          canEdit && rowEditable === true && selected.id !== null ? (
            <FeatureHistory
              key={String(selected.id)}
              layerId={layer.id}
              registered={isRegisteredTable(layer)}
              featureId={selected.id}
              fields={fields}
              onRestored={(result) => {
                toast.success(restoredMessage(result, layer.mode));
                void showSaved(result);
              }}
            />
          ) : null
        }
        className="order-2 lg:order-none lg:col-span-full lg:mt-4"
      />
    ) : null;

  const splitRef = useRef<HTMLDivElement>(null);
  const template = showMap ? `${split}% 0.75rem minmax(0, 1fr)` : "minmax(0, 1fr)";

  // The table and the map fill the page from its top while a feature is open, with the
  // feature under them. Not for its photos and files: those are in the form itself.
  const opened = editing
    ? editing.kind === "item" && editing.toFiles
      ? null
      : `edit:${editing.version}`
    : selected && `${selected.key}:${selected.focus}`;
  useEffect(() => {
    if (opened === null) return;
    const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    splitRef.current?.scrollIntoView?.({ block: "start", behavior: still ? "auto" : "smooth" });
  }, [opened]);

  return (
    <div className="space-y-4">
      {layer.access === "rows" && (
        <Alert tone="info">Showing only the rows your teams can read.</Alert>
      )}
      {canManage && layer.editBlock === "replace_active" && (
        <Alert tone="info">
          The layer's data is being replaced. Editing is back once that finishes.
        </Alert>
      )}

      {layer.editBlock === "paused" && can(user, "administer") && (
        <Alert tone="warning">
          Editing this table is paused.{" "}
          <a href={`#${EDITING_ANCHOR}`} className="underline">
            See why
          </a>
        </Alert>
      )}

      <SendingElsewhere
        queue={queue}
        shown={editing ? editTarget : selectedTarget}
        onShow={
          editing
            ? null
            : ({ id }) => {
                const bbox = rows.find((feature) => feature.key === keyOf(id))?.row.bbox ?? null;
                setSelected({ key: keyOf(id), id, bbox, fit: true, focus: 0 });
              }
        }
      />
      {leaveDialog}
      <ConfirmDialog
        open={askCancel}
        onOpenChange={setAskCancel}
        title="Discard the new feature?"
        confirmLabel="Discard"
        cancelLabel="Keep editing"
        tone="danger"
        onConfirm={stopEdit}
      >
        Its photos and files aren't sent yet. They are lost with it.
      </ConfirmDialog>

      <div
        ref={splitRef}
        data-testid="data-split"
        className="flex scroll-mt-4 flex-col gap-4 lg:grid lg:grid-rows-[max(34rem,calc(100dvh-14.5rem))] lg:gap-0"
        style={{ gridTemplateColumns: template }}
      >
        <section
          aria-labelledby="data-rows-title"
          className="order-3 flex h-[75vh] min-h-0 min-w-0 flex-col overflow-hidden rounded-lg border border-neutral-200 bg-surface lg:order-none lg:h-auto"
        >
          <div className="space-y-2 border-b border-neutral-200 p-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h2 id="data-rows-title" className="text-base font-semibold text-neutral-900">
                  Rows
                </h2>
                <p className="text-sm text-neutral-600">
                  <RowEstimate page={first} filtered={filtered || layer.access === "rows"} />
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {canAdd && (
                  <Button onClick={startNew} disabled={editing !== null}>
                    <LuPlus className="size-4" aria-hidden />
                    Add feature
                  </Button>
                )}
                <CountRows layerId={layer.id} query={{ rule, bbox, broken }} />
                {layerExportable(layer, canManage) && (
                  <ExportButton
                    layer={layer}
                    filters={applied}
                    // The map view's box and "Breaks a rule" are not exported (D-153), so
                    // then the export holds more than the rows shown.
                    label={
                      !bbox && !broken
                        ? "Export these rows"
                        : rule
                          ? "Export filtered rows"
                          : "Export all rows"
                    }
                  />
                )}
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <FilterBar
                layer={layer}
                attributes={columns}
                filters={draft}
                checked={checked}
                onChange={setDraft}
                onRemove={removeFilter}
              />
              <div className="flex flex-wrap items-center gap-2">
                {hasRules && (
                  <span className="flex items-center gap-1.5">
                    <Switch
                      checked={broken}
                      onCheckedChange={setWantsBroken}
                      label={<span className="text-sm font-normal">Breaks a rule</span>}
                    />
                    <span role="status" className="text-sm text-neutral-600">
                      {broken && brokenError && !brokenCount && toMessage(brokenError)}
                      {broken &&
                        brokenCount &&
                        `${brokenCount.count.toLocaleString()} ${brokenCount.count === 1 ? "row" : "rows"}`}
                    </span>
                  </span>
                )}
                <Switch
                  checked={inView && showMap}
                  onCheckedChange={setInView}
                  disabled={!showMap}
                  label={<span className="text-sm font-normal">Only rows in the map view</span>}
                />
                <ColumnMenu
                  columns={hideable.map((column) => ({
                    id: column.name,
                    label: distinctLabel(layer, column.name),
                    visible: !hidden.includes(column.name),
                  }))}
                  onToggle={toggleShown}
                />
                <ToggleGroup
                  aria-label="Row density"
                  value={[density]}
                  onValueChange={(next) => {
                    const value = next[0];
                    if (value === "compact" || value === "comfortable") setDensity(value);
                  }}
                >
                  <Tooltip label="Compact rows">
                    <Toggle
                      value="compact"
                      aria-label="Compact rows"
                      className="size-7 justify-center"
                    >
                      <LuRows4 className="size-4" aria-hidden />
                    </Toggle>
                  </Tooltip>
                  <Tooltip label="Comfortable rows">
                    <Toggle
                      value="comfortable"
                      aria-label="Comfortable rows"
                      className="size-7 justify-center"
                    >
                      <LuRows3 className="size-4" aria-hidden />
                    </Toggle>
                  </Tooltip>
                </ToggleGroup>
                <Tooltip label={showMap ? "Hide the map" : "Show the map"}>
                  <Toggle
                    aria-label="Show map"
                    pressed={showMap}
                    disabled={editing !== null}
                    onPressedChange={setMapShown}
                    className="size-8 justify-center rounded-md border border-neutral-300"
                  >
                    <LuMap className="size-4" aria-hidden />
                  </Toggle>
                </Tooltip>
              </div>
            </div>
          </div>

          {error && (
            <div className="space-y-2 border-b border-neutral-200 p-3">
              {error.status === 400 ? (
                <Alert>{error.message}</Alert>
              ) : (
                <Alert title="The rows could not be loaded">{error.message}</Alert>
              )}
              {sort && <Button onClick={() => setSort(null)}>Remove sorting</Button>}
            </div>
          )}

          {isLoading && !pages ? (
            <div className="p-3">
              <TableSkeleton label="Loading rows" columns={3} framed={false} />
            </div>
          ) : (
            <FeatureTable
              attributes={columns}
              fields={fields}
              featureId={featureId}
              rows={rows}
              hidden={hidden}
              widths={widths}
              onWidths={setWidths}
              density={density}
              sorting={first?.sorting}
              sort={sort}
              onSort={(name) => setSort((current) => nextSort(current, name))}
              selectedKey={selected?.key ?? null}
              onSelect={selectRow}
              onHover={(feature) => setHover(feature?.row.bbox ?? null)}
              onMove={move}
              onEdit={startEdit}
              onClear={() => {
                if (!editing) setSelected(null);
              }}
              footer={
                <TableEnd
                  count={rows.length}
                  hasMore={hasMore}
                  loadingMore={loadingMore}
                  onLoadMore={loadMore}
                  empty={
                    pages !== undefined && rows.length === 0
                      ? broken
                        ? rule || bbox
                          ? "None of these rows breaks a rule."
                          : "No row breaks a rule."
                        : bbox
                          ? "No rows in the map view."
                          : rule
                            ? "No rows match the filters."
                            : canAdd
                              ? "No rows yet. Use Add feature to draw the first one."
                              : "No rows."
                      : null
                  }
                />
              }
            />
          )}

          <footer className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-neutral-200 px-3 py-1.5 text-xs text-neutral-500">
            <p className="flex items-center gap-2">
              {rows.length.toLocaleString()} {rows.length === 1 ? "row" : "rows"} loaded
              {isValidating && !isLoading && <Spinner className="size-3.5 text-neutral-400" />}
            </p>
            <p className="hidden sm:block">
              <kbd className="font-sans">↑</kbd> <kbd className="font-sans">↓</kbd> select ·{" "}
              {canEdit && (
                <>
                  <kbd className="font-sans">E</kbd> edit ·{" "}
                </>
              )}
              <kbd className="font-sans">Esc</kbd> clear
            </p>
          </footer>
          {first && first.featureId === null && (
            <p className="border-t border-neutral-200 px-3 py-2 text-xs text-neutral-500">
              {canManage ? (
                <>
                  Rows have no id: pick a feature id column in{" "}
                  <Link href={`/layers/${layer.id}/fields`} className="link-inline">
                    Fields
                  </Link>{" "}
                  to link to single features.
                </>
              ) : (
                "Rows have no id, so single features cannot be linked."
              )}
            </p>
          )}
        </section>

        {showMap && <SplitHandle split={split} onSplit={setSplit} container={splitRef} />}

        {showMap && (
          <div className="relative order-1 h-72 min-h-0 min-w-0 overflow-hidden rounded-lg border border-neutral-200 bg-surface lg:order-none lg:h-auto">
            <Suspense
              fallback={
                <div className="flex h-full items-center justify-center">
                  <Spinner label="Loading map" />
                </div>
              }
            >
              <EditableMap
                key={mapVersion}
                slug={layer.slug}
                highlight={highlight}
                hover={hover}
                tilesVersion={tilesVersion}
                session={session}
                onFeatureClick={onFeatureClick}
                onViewChange={setView}
              />
            </Suspense>
          </div>
        )}
        {editing && (
          <section
            aria-label="Feature"
            className="order-2 rounded-lg border border-neutral-200 bg-surface p-4 lg:order-none lg:col-span-full lg:mt-4"
          >
            {editing.kind === "item" && !editItem ? (
              editError ? (
                <div className="space-y-3">
                  <Alert title="The feature could not be loaded">{editError.message}</Alert>
                  <Button onClick={stopEdit}>Close</Button>
                </div>
              ) : (
                <div className="flex justify-center py-6">
                  <Spinner label="Loading feature" />
                </div>
              )
            ) : (
              <FeatureForm
                key={sessionKey ?? "none"}
                layer={layer}
                featureId={featureId}
                item={editItem}
                geometry={geometry}
                geometryChanged={geometryChanged}
                onSaved={(result) => void onSaved(result)}
                onCancel={() => {
                  if (heldFiles()) setAskCancel(true);
                  else stopEdit();
                }}
                onLoadVersion={loadVersion}
                files={
                  hasFiles &&
                  (editTarget || editing.kind === "new") && (
                    <FilesEditor
                      layerId={layer.id}
                      target={editTarget}
                      queue={queue}
                      onReload={() => void reloadFeature(editTarget)}
                      focusOnOpen={editing.kind === "item" && editing.toFiles === true}
                    />
                  )
                }
              />
            )}
          </section>
        )}
        {panel}
      </div>

      {/* What goes with changing the rows (D-198): under them, so that they stay on top. */}
      <div className="grid gap-6 pt-2 lg:grid-cols-2 lg:*:only:col-span-full">
        {can(user, "administer") && isRegisteredTable(layer) && (
          <EditingSection key={`editing-${layer.id}`} layer={layer} />
        )}
        {canManage && canHaveAttachments(layer) && (
          <AttachmentsSection key={`attachments-${layer.id}`} layer={layer} />
        )}
        <Card title="OGC API Features">
          <CopyField
            label="Features URL"
            value={`${window.location.origin}/ogc/collections/${encodeURIComponent(layer.slug)}/items`}
            description="For QGIS and other OGC API Features clients. Private layers need a tile token or key."
          />
        </Card>
      </div>
      {canManage && (isReplaceable(layer) || isRegisteredTable(layer)) && (
        <div className="pt-2 empty:hidden">
          <EditHistory
            key={`edits-${layer.id}`}
            layer={layer}
            onRestored={(result) => void (editing ? reloadShown() : showSaved(result))}
          />
        </div>
      )}
    </div>
  );
}

/**
 * The handle between table and map: drag it, or focus it and use ←/→; a
 * double-click puts it back.
 */
function SplitHandle({
  split,
  onSplit,
  container,
}: {
  split: number;
  onSplit: (split: number) => void;
  container: RefObject<HTMLDivElement | null>;
}) {
  const [dragging, setDragging] = useState(false);
  const toSplit = (clientX: number) => {
    const rect = container.current?.getBoundingClientRect();
    if (rect && rect.width > 0) onSplit(clampSplit(((clientX - rect.left) / rect.width) * 100));
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const step = event.key === "ArrowLeft" ? -5 : event.key === "ArrowRight" ? 5 : 0;
    if (step === 0) return;
    event.preventDefault();
    onSplit(clampSplit(split + step));
  };
  return (
    // biome-ignore lint/a11y/useSemanticElements: the WAI-ARIA window splitter: focusable and draggable, with a grip inside, which an <hr> cannot hold.
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the table and the map"
      aria-valuenow={split}
      aria-valuemin={SPLIT_MIN}
      aria-valuemax={SPLIT_MAX}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onDoubleClick={() => onSplit(SPLIT_DEFAULT)}
      onPointerDown={(event: PointerEvent<HTMLDivElement>) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        setDragging(true);
      }}
      onPointerMove={(event) => {
        if (dragging) toSplit(event.clientX);
      }}
      onPointerUp={() => setDragging(false)}
      onPointerCancel={() => setDragging(false)}
      className="group hidden cursor-col-resize touch-none items-center justify-center outline-none select-none lg:flex"
    >
      <span
        className={cx(
          "h-12 w-1 rounded-full transition-colors",
          dragging
            ? "bg-primary-500"
            : "bg-neutral-300 group-hover:bg-neutral-400 group-focus-visible:bg-primary-500",
        )}
      />
    </div>
  );
}

/** Under the rows: more load on their own as the end scrolls into view; a button does it too. */
function TableEnd({
  count,
  hasMore,
  loadingMore,
  onLoadMore,
  empty,
}: {
  count: number;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  empty: string | null;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const loadRef = useRef(onLoadMore);
  loadRef.current = onLoadMore;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new count observes again, in case the end is still in view.
  useEffect(() => {
    const element = ref.current;
    if (!element || !hasMore || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) loadRef.current();
      },
      { root: element.parentElement, rootMargin: "300px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [hasMore, count]);

  if (empty) return <p className="px-3 py-8 text-center text-sm text-neutral-500">{empty}</p>;
  return (
    <div ref={ref} className="flex justify-center px-3 py-3 text-xs text-neutral-500">
      {loadingMore ? (
        <span className="inline-flex items-center gap-2">
          <LuLoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden />
          Loading more rows
        </span>
      ) : hasMore ? (
        <Button onClick={onLoadMore}>Load more rows</Button>
      ) : count > 0 ? (
        `All ${count.toLocaleString()} ${count === 1 ? "row" : "rows"} loaded`
      ) : null}
    </div>
  );
}

function RowEstimate({ page, filtered }: { page: ItemPage | undefined; filtered: boolean }) {
  if (!page || filtered) return null;
  if (page.estimatedCount === null) return <>Row count not known yet.</>;
  return <>About {page.estimatedCount.toLocaleString()} rows</>;
}

/** "Count rows": the exact count with the current filters, run only on request. */
function CountRows({ layerId, query }: { layerId: string; query: RowQuery }) {
  const url = countUrl(layerId, query);
  const [result, setResult] = useState<
    { url: string; count: ItemCount } | { url: string; error: string } | null
  >(null);
  const [busy, setBusy] = useState(false);

  async function count() {
    setBusy(true);
    try {
      setResult({ url, count: await api<ItemCount>(url) });
    } catch (error) {
      setResult({ url, error: toMessage(error) });
    } finally {
      setBusy(false);
    }
  }

  // A result for other filters is stale.
  const current = result?.url === url ? result : null;
  return (
    <div className="flex items-center gap-3">
      {current && "count" in current && (
        <span role="status" className="text-sm text-neutral-700">
          {current.count.count.toLocaleString()} {current.count.count === 1 ? "row" : "rows"}
        </span>
      )}
      {current && "error" in current && (
        <span role="alert" className="text-sm text-red-700">
          {current.error}
        </span>
      )}
      <Button onClick={count} busy={busy}>
        Count rows
      </Button>
    </div>
  );
}
