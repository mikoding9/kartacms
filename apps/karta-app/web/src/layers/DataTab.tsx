/**
 * Layer detail › Data (/layers/:id/data, D-090): the rows behind a feature layer,
 * from the item API with the session. Filters are equality and contains per column;
 * columns are not sortable (a sort on an unindexed column scans the table). The
 * count is PostgreSQL's estimate until "Count rows" asks for the exact one. A
 * selected row is outlined on the preview above: its bounding box at once, then
 * its real geometry from `GET …/items/:fid` (D-129).
 *
 * Editing (D-125, D-129), when `layer.canEdit`: each row gets Edit and the card
 * gets "Add feature". Either opens the feature form beside the map and puts the
 * map in edit mode (EditableMap, terra-draw loaded only then). The item being
 * edited is the one fetched when editing began, so a refetch cannot swap it
 * under the form. After a save the rows, the layer and the map's tiles are
 * loaded again, and a note says when the tiles show the change for the mode.
 */
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import {
  LuChevronLeft,
  LuChevronRight,
  LuHash,
  LuPencil,
  LuPlus,
  LuX,
  LuZoomIn,
} from "react-icons/lu";
import useSWR, { useSWRConfig } from "swr";
import { Link } from "wouter";
import { ApiError, api } from "../api/client.ts";
import type {
  Geometry,
  Item,
  ItemCount,
  ItemPage,
  ItemRow,
  Layer,
  LayerMode,
} from "../api/types.ts";
import { ExportButton } from "../exports/ExportButton.tsx";
import { layerExportable } from "../exports/formats.ts";
import type { EditSession } from "../map/EditableMap.tsx";
import { drawModes, geometryBBox, geometryFamily } from "../map/editing.ts";
import type { BBox, HighlightTarget } from "../map/highlight.ts";
import { Alert, Button, CopyField, Spinner } from "../ui/index.tsx";
import { FeatureForm, type SavedAction, type SavedResult } from "./FeatureForm.tsx";
import { FilterControl } from "./FilterControl.tsx";
import {
  activeFilters,
  type ColumnFilter,
  countUrl,
  type Filters,
  filterLabel,
  formatCell,
  formatElapsed,
  itemsUrl,
  orderColumns,
} from "./items.ts";
import { Card, cx } from "./shared.tsx";

// MapLibre is most of the bundle: load it only where a map is shown.
const EditableMap = lazy(() =>
  import("../map/EditableMap.tsx").then((module) => ({ default: module.EditableMap })),
);

/** How long typing in a filter settles before the rows are fetched again. */
export const FILTER_DELAY_MS = 400;

const toMessage = (error: unknown) =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

const sameFilters = (a: Filters, b: Filters) => JSON.stringify(a) === JSON.stringify(b);

export const itemUrl = (layerId: string, id: string | number) =>
  `/api/layers/${encodeURIComponent(layerId)}/items/${encodeURIComponent(String(id))}`;

/** What the panel says after a save: when the map shows it depends on the mode (D-126). */
export function savedMessage(action: SavedAction, mode: LayerMode): string {
  const done = action === "delete" ? "Deleted." : "Saved.";
  if (mode === "cached") return `${done} Map tiles update on the next load.`;
  if (mode === "published") return `${done} The published tiles update after the rebuild finishes.`;
  return done;
}

interface Selection {
  key: string;
  id: string | number | null;
  bbox: BBox | null;
}

/** The feature being edited: a new one, or an item frozen when editing began. */
type Editing =
  | { kind: "new"; version: number }
  | { kind: "item"; id: string | number; item: Item | null; version: number };

export function DataTab({ layer, isAdmin }: { layer: Layer; isAdmin: boolean }) {
  const [draft, setDraft] = useState<Filters>({});
  const [applied, setApplied] = useState<Filters>({});
  const [cursor, setCursor] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<Selection | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [drawn, setDrawn] = useState<{ key: string; geometry: Geometry | null } | null>(null);
  const [tilesVersion, setTilesVersion] = useState(0);
  const [saved, setSaved] = useState<string | null>(null);
  const versionRef = useRef(0);
  const { mutate } = useSWRConfig();

  const appliedRef = useRef(applied);
  appliedRef.current = applied;
  const apply = (next: Filters) => {
    const clean = activeFilters(next);
    if (sameFilters(clean, appliedRef.current)) return;
    setApplied(clean);
    setCursor(null);
    setPage(1);
  };

  // Typing settles before the rows are fetched again.
  // biome-ignore lint/correctness/useExhaustiveDependencies: apply reads the latest state through a ref.
  useEffect(() => {
    const timer = setTimeout(() => apply(draft), FILTER_DELAY_MS);
    return () => clearTimeout(timer);
  }, [draft]);

  const { data, error, isLoading, isValidating } = useSWR<ItemPage, ApiError>(
    itemsUrl(layer.id, applied, cursor),
    { keepPreviousData: true },
  );

  const featureId = data ? data.featureId : (layer.effectiveFeatureId ?? null);
  const columns = orderColumns(
    layer.attributes.filter((attribute) => attribute.name !== layer.geometryColumn),
    featureId,
  );

  const setFilter = (name: string, filter: ColumnFilter) =>
    setDraft((current) => ({ ...current, [name]: filter }));
  const removeFilter = (name: string) => {
    const next = { ...draft };
    delete next[name];
    setDraft(next);
    apply(next);
  };

  const go = (target: string | null | undefined, delta: number) => {
    if (!target) return;
    setCursor(target);
    setPage((current) => Math.max(1, current + delta));
  };

  const rowKey = (row: ItemRow, index: number) =>
    row.id !== null ? `id:${row.id}` : `row:${page}:${index}`;
  const select = (row: ItemRow, index: number) => {
    if (row.bbox) setSelected({ key: rowKey(row, index), id: row.id, bbox: row.bbox });
  };

  // The selected row's real geometry (D-129); its box shows until it arrives.
  const { data: selectedItem } = useSWR<{ item: Item }, ApiError>(
    selected?.id != null ? itemUrl(layer.id, selected.id) : null,
  );
  const highlight = useMemo<HighlightTarget | null>(() => {
    if (!selected) return null;
    const geometry =
      selectedItem && String(selectedItem.item.id) === String(selected.id)
        ? selectedItem.item.geometry
        : null;
    return { bbox: selected.bbox, geometry };
  }, [selected, selectedItem]);

  // Editing (D-125): only for editors, and only on a layer with a geometry to draw.
  const canEdit = layer.canEdit === true;
  const family = geometryFamily(layer.geometryType);
  const startEdit = (row: ItemRow, index: number) => {
    if (row.id === null) return;
    setSaved(null);
    setSelected({ key: rowKey(row, index), id: row.id, bbox: row.bbox });
    versionRef.current += 1;
    setEditing({ kind: "item", id: row.id, item: null, version: versionRef.current });
  };
  const startNew = () => {
    setSaved(null);
    setSelected(null);
    versionRef.current += 1;
    setEditing({ kind: "new", version: versionRef.current });
  };
  const stopEdit = () => {
    setEditing(null);
    setDrawn(null);
  };

  // Freeze the item when it arrives, so a refetch does not replace it under the form.
  const { data: editData, error: editError } = useSWR<{ item: Item }, ApiError>(
    editing?.kind === "item" && !editing.item ? itemUrl(layer.id, editing.id) : null,
  );
  useEffect(() => {
    if (editing?.kind !== "item" || editing.item || !editData) return;
    if (String(editData.item.id) !== String(editing.id)) return;
    setEditing({ ...editing, item: editData.item });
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
  const geometryChanged = drawn !== null && drawn.key === sessionKey;
  const sessionKeyRef = useRef(sessionKey);
  sessionKeyRef.current = sessionKey;

  // biome-ignore lint/correctness/useExhaustiveDependencies: the key names the item and version.
  const session = useMemo<EditSession | null>(
    () =>
      sessionKey === null
        ? null
        : {
            key: sessionKey,
            geometryType: layer.geometryType,
            geometry: editItem?.geometry ?? null,
            draw: editing?.kind === "new",
            onChange: (next) => {
              const key = sessionKeyRef.current;
              if (key) setDrawn({ key, geometry: next });
            },
          },
    [sessionKey],
  );

  const onSaved = async (result: SavedResult) => {
    stopEdit();
    setSaved(savedMessage(result.action, layer.mode));
    setTilesVersion((current) => current + 1);
    if (result.item) {
      const item = result.item;
      void mutate(itemUrl(layer.id, item.id), { item }, { revalidate: false });
      setSelected({ key: `id:${item.id}`, id: item.id, bbox: geometryBBox(item.geometry) });
    } else {
      setSelected(null);
    }
    const prefix = `/api/layers/${encodeURIComponent(layer.id)}/items`;
    await Promise.all([
      mutate((key) => typeof key === "string" && key.startsWith(`${prefix}?`)),
      mutate(`/api/layers/${encodeURIComponent(layer.id)}`),
    ]);
  };

  const loadVersion = (item: Item) => {
    versionRef.current += 1;
    setDrawn(null);
    setEditing({ kind: "item", id: item.id, item, version: versionRef.current });
  };

  const chips = Object.entries(applied);
  const filtered = chips.length > 0;

  return (
    <div className="space-y-6">
      {layer.access === "rows" && (
        <Alert tone="info">Showing only the rows your role can read.</Alert>
      )}
      {isAdmin && layer.editBlock === "replace_active" && (
        <Alert tone="info">
          The layer's data is being replaced. Editing is back once that finishes.
        </Alert>
      )}
      {saved && <Alert tone="success">{saved}</Alert>}

      <div className={cx("grid gap-4", editing && "lg:grid-cols-[minmax(0,1fr)_22rem]")}>
        <div
          className={cx(
            "overflow-hidden rounded-lg border border-neutral-200 bg-surface",
            editing ? "h-[34rem]" : "h-72",
          )}
        >
          <Suspense
            fallback={
              <div className="flex h-full items-center justify-center">
                <Spinner label="Loading map" />
              </div>
            }
          >
            <EditableMap
              slug={layer.slug}
              highlight={highlight}
              tilesVersion={tilesVersion}
              session={session}
            />
          </Suspense>
        </div>
        {editing && (
          <section
            aria-label="Feature"
            className="rounded-lg border border-neutral-200 bg-surface p-4"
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
                onCancel={stopEdit}
                onLoadVersion={loadVersion}
              />
            )}
          </section>
        )}
      </div>

      <Card
        title="Rows"
        description={<RowEstimate page={data} filtered={filtered || layer.access === "rows"} />}
        actions={
          <>
            {canEdit && drawModes(family).length > 0 && (
              <Button onClick={startNew}>
                <LuPlus className="size-4" aria-hidden />
                Add feature
              </Button>
            )}
            <CountRows layerId={layer.id} filters={applied} />
            {layerExportable(layer, isAdmin) && (
              <ExportButton layer={layer} filters={applied} label="Export these rows" />
            )}
          </>
        }
      >
        {chips.length > 0 && (
          <ul aria-label="Filters" className="mb-3 flex flex-wrap gap-2">
            {chips.map(([name, filter]) => (
              <li
                key={name}
                className="inline-flex items-center gap-1 rounded-full bg-primary-50 py-0.5 pr-1 pl-2.5 text-xs text-primary-800"
              >
                <span className="font-mono">{filterLabel(name, filter)}</span>
                <button
                  type="button"
                  aria-label={`Remove filter on ${name}`}
                  onClick={() => removeFilter(name)}
                  className="rounded-full p-0.5 hover:bg-primary-100 focus-visible:outline-2 focus-visible:outline-primary-600"
                >
                  <LuX className="size-3.5" aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        )}
        {error && (
          <div className="mb-3">
            {error.status === 400 ? (
              <Alert>{error.message}</Alert>
            ) : (
              <Alert title="The rows could not be loaded">{error.message}</Alert>
            )}
          </div>
        )}

        <div className="overflow-x-auto rounded-md border border-neutral-200">
          <table className="min-w-full text-left text-sm">
            <thead className="bg-neutral-50 text-xs text-neutral-600">
              <tr>
                <th scope="col" className="px-3 py-2 font-medium">
                  Geometry
                </th>
                {columns.map((column) => (
                  <th key={column.name} scope="col" className="px-3 py-2 font-medium">
                    <span className="inline-flex items-center gap-1 font-mono">
                      {column.name === featureId && (
                        <LuHash className="size-3 text-neutral-400" aria-label="Feature id" />
                      )}
                      {column.name}
                    </span>
                  </th>
                ))}
              </tr>
              <tr className="border-t border-neutral-200">
                <td className="px-3 py-1.5 text-neutral-400">Filter</td>
                {columns.map((column) => (
                  <td key={column.name} className="px-3 py-1.5 align-top">
                    <FilterControl
                      attribute={column}
                      filter={draft[column.name]}
                      onChange={(filter) => setFilter(column.name, filter)}
                    />
                  </td>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100">
              {data?.rows.map((row, index) => {
                const key = rowKey(row, index);
                const isSelected = selected?.key === key;
                return (
                  <tr
                    key={key}
                    aria-selected={isSelected}
                    onClick={() => select(row, index)}
                    className={cx(
                      row.bbox && "cursor-pointer",
                      isSelected ? "bg-amber-50" : "hover:bg-neutral-50",
                    )}
                  >
                    <td className="px-3 py-1.5 whitespace-nowrap">
                      <span className="inline-flex items-center gap-2">
                        <Button
                          variant="ghost"
                          className="px-1.5 py-1"
                          disabled={!row.bbox}
                          aria-label={`Zoom to row ${row.id ?? index + 1}`}
                          title={row.bbox ? "Zoom to" : "No geometry"}
                          onClick={(event) => {
                            event.stopPropagation();
                            select(row, index);
                          }}
                        >
                          <LuZoomIn className="size-4" aria-hidden />
                        </Button>
                        {canEdit && row.id !== null && (
                          <Button
                            variant="ghost"
                            className="px-1.5 py-1"
                            aria-label={`Edit row ${row.id}`}
                            title="Edit"
                            onClick={(event) => {
                              event.stopPropagation();
                              startEdit(row, index);
                            }}
                          >
                            <LuPencil className="size-4" aria-hidden />
                          </Button>
                        )}
                        <span className="text-neutral-700">
                          {row.geometryType ?? <span className="text-neutral-400">null</span>}
                        </span>
                      </span>
                    </td>
                    {columns.map((column) => (
                      <Cell key={column.name} value={row.properties[column.name]} />
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
          {isLoading && (
            <div className="flex justify-center py-6">
              <Spinner label="Loading rows" />
            </div>
          )}
          {data && data.rows.length === 0 && (
            <p className="px-3 py-6 text-center text-sm text-neutral-500">
              {filtered ? "No rows match the filters." : "No rows."}
            </p>
          )}
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
          <p className="flex items-center gap-2 text-xs text-neutral-500">
            Page {page}
            {data && ` · ${formatElapsed(data.elapsedMs)}`}
            {isValidating && !isLoading && <Spinner className="size-3.5 text-neutral-400" />}
          </p>
          <div className="flex gap-2">
            <Button disabled={!data?.prev} onClick={() => go(data?.prev, -1)}>
              <LuChevronLeft className="size-4" aria-hidden />
              Previous
            </Button>
            <Button disabled={!data?.next} onClick={() => go(data?.next, 1)}>
              Next
              <LuChevronRight className="size-4" aria-hidden />
            </Button>
          </div>
        </div>

        {data && data.featureId === null && (
          <p className="mt-3 text-xs text-neutral-500">
            {isAdmin ? (
              <>
                Rows have no id: pick a feature id column in{" "}
                <Link href={`/layers/${layer.id}`} className="text-link hover:underline">
                  Settings
                </Link>{" "}
                to link to single features.
              </>
            ) : (
              "Rows have no id, so single features cannot be linked."
            )}
          </p>
        )}
      </Card>

      <Card title="OGC API Features">
        <CopyField
          label="Features URL"
          value={`${window.location.origin}/ogc/collections/${encodeURIComponent(layer.slug)}/items`}
          description="For QGIS and other OGC API Features clients. Private layers need a tile token or key."
        />
      </Card>
    </div>
  );
}

function RowEstimate({ page, filtered }: { page: ItemPage | undefined; filtered: boolean }) {
  if (!page || filtered) return null;
  if (page.estimatedCount === null) return <>Row count not known yet.</>;
  return <>About {page.estimatedCount.toLocaleString()} rows</>;
}

/** "Count rows": the exact count with the current filters, run only on request. */
function CountRows({ layerId, filters }: { layerId: string; filters: Filters }) {
  const url = countUrl(layerId, filters);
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
          <span className="text-neutral-500"> · {formatElapsed(current.count.elapsedMs)}</span>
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

function Cell({ value }: { value: unknown }) {
  const cell = formatCell(value);
  return (
    <td
      className={cx(
        "px-3 py-1.5 whitespace-nowrap",
        cell.isNull ? "text-neutral-400 italic" : "text-neutral-900",
      )}
      title={cell.full}
    >
      {cell.text}
    </td>
  );
}
