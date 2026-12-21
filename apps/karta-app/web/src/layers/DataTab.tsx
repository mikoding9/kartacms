/**
 * Layer detail › Data (/layers/:id/data, D-090): the rows behind a feature layer,
 * from the item API with the session. Filters are equality and contains per column;
 * columns are not sortable (a sort on an unindexed column scans the table). The
 * count is PostgreSQL's estimate until "Count rows" asks for the exact one. A row's
 * bounding box outlines it on the preview above.
 */
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { LuChevronLeft, LuChevronRight, LuHash, LuX, LuZoomIn } from "react-icons/lu";
import useSWR from "swr";
import { Link } from "wouter";
import { ApiError, api } from "../api/client.ts";
import type { ItemCount, ItemPage, ItemRow, Layer, LayerAttribute } from "../api/types.ts";
import type { BBox } from "../map/highlight.ts";
import { Alert, Button, CopyField, Spinner } from "../ui/index.tsx";
import {
  activeFilters,
  type ColumnFilter,
  countUrl,
  type FilterInput,
  type Filters,
  filterInput,
  filterLabel,
  formatCell,
  formatElapsed,
  itemsUrl,
  orderColumns,
} from "./items.ts";
import { Card, cx } from "./shared.tsx";

// MapLibre is most of the bundle: load it only where a map is shown.
const LayerMap = lazy(() =>
  import("../map/LayerMap.tsx").then((module) => ({ default: module.LayerMap })),
);

/** How long typing in a filter settles before the rows are fetched again. */
export const FILTER_DELAY_MS = 400;

const toMessage = (error: unknown) =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

const sameFilters = (a: Filters, b: Filters) => JSON.stringify(a) === JSON.stringify(b);

export function DataTab({ layer, isAdmin }: { layer: Layer; isAdmin: boolean }) {
  const [draft, setDraft] = useState<Filters>({});
  const [applied, setApplied] = useState<Filters>({});
  const [cursor, setCursor] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<{ key: string; bbox: BBox } | null>(null);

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
    if (row.bbox) setSelected({ key: rowKey(row, index), bbox: row.bbox });
  };

  const chips = Object.entries(applied);
  const filtered = chips.length > 0;

  return (
    <div className="space-y-6">
      {layer.access === "rows" && (
        <Alert tone="info">Showing only the rows your role can read.</Alert>
      )}

      <div className="h-72 overflow-hidden rounded-lg border border-gray-200 bg-white">
        <Suspense
          fallback={
            <div className="flex h-full items-center justify-center">
              <Spinner label="Loading map" />
            </div>
          }
        >
          <LayerMap slug={layer.slug} highlight={selected?.bbox ?? null} />
        </Suspense>
      </div>

      <Card
        title="Rows"
        description={<RowEstimate page={data} filtered={filtered} />}
        actions={<CountRows layerId={layer.id} filters={applied} />}
      >
        {chips.length > 0 && (
          <ul aria-label="Filters" className="mb-3 flex flex-wrap gap-2">
            {chips.map(([name, filter]) => (
              <li
                key={name}
                className="inline-flex items-center gap-1 rounded-full bg-blue-50 py-0.5 pr-1 pl-2.5 text-xs text-blue-800"
              >
                <span className="font-mono">{filterLabel(name, filter)}</span>
                <button
                  type="button"
                  aria-label={`Remove filter on ${name}`}
                  onClick={() => removeFilter(name)}
                  className="rounded-full p-0.5 hover:bg-blue-100 focus-visible:outline-2 focus-visible:outline-blue-600"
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

        <div className="overflow-x-auto rounded-md border border-gray-200">
          <table className="min-w-full text-left text-sm">
            <thead className="bg-gray-50 text-xs text-gray-600">
              <tr>
                <th scope="col" className="px-3 py-2 font-medium">
                  Geometry
                </th>
                {columns.map((column) => (
                  <th key={column.name} scope="col" className="px-3 py-2 font-medium">
                    <span className="inline-flex items-center gap-1 font-mono">
                      {column.name === featureId && (
                        <LuHash className="size-3 text-gray-400" aria-label="Feature id" />
                      )}
                      {column.name}
                    </span>
                  </th>
                ))}
              </tr>
              <tr className="border-t border-gray-200">
                <td className="px-3 py-1.5 text-gray-400">Filter</td>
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
            <tbody className="divide-y divide-gray-100">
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
                      isSelected ? "bg-amber-50" : "hover:bg-gray-50",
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
                        <span className="text-gray-700">
                          {row.geometryType ?? <span className="text-gray-400">null</span>}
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
            <p className="px-3 py-6 text-center text-sm text-gray-500">
              {filtered ? "No rows match the filters." : "No rows."}
            </p>
          )}
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
          <p className="flex items-center gap-2 text-xs text-gray-500">
            Page {page}
            {data && ` · ${formatElapsed(data.elapsedMs)}`}
            {isValidating && !isLoading && <Spinner className="size-3.5 text-gray-400" />}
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
          <p className="mt-3 text-xs text-gray-500">
            {isAdmin ? (
              <>
                Rows have no id: pick a feature id column in{" "}
                <Link href={`/layers/${layer.id}`} className="text-blue-600 hover:underline">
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
        <span role="status" className="text-sm text-gray-700">
          {current.count.count.toLocaleString()} {current.count.count === 1 ? "row" : "rows"}
          <span className="text-gray-500"> · {formatElapsed(current.count.elapsedMs)}</span>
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
        cell.isNull ? "text-gray-400 italic" : "text-gray-900",
      )}
      title={cell.full}
    >
      {cell.text}
    </td>
  );
}

const INPUT =
  "w-full min-w-24 rounded border border-gray-300 bg-white px-2 py-1 text-xs text-gray-900 " +
  "focus:border-blue-600 focus:outline-2 focus:outline-blue-600/30";

const PLACEHOLDER: Record<FilterInput, string> = {
  text: "",
  number: "=",
  boolean: "",
  date: "",
  timestamp: "e.g. 2026-01-31T12:00:00Z",
  uuid: "=",
};

/** One column's filter: equality, or for text contains or equals. */
function FilterControl({
  attribute,
  filter,
  onChange,
}: {
  attribute: LayerAttribute;
  filter: ColumnFilter | undefined;
  onChange: (filter: ColumnFilter) => void;
}) {
  const input = filterInput(attribute);
  if (!input) return null;
  const label = `Filter ${attribute.name}`;
  const op = filter?.op ?? (input === "text" ? "contains" : "eq");
  const value = filter?.value ?? "";

  if (input === "boolean") {
    return (
      <select
        aria-label={label}
        value={value}
        onChange={(event) => onChange({ op: "eq", value: event.target.value })}
        className={INPUT}
      >
        <option value="">Any</option>
        <option value="true">true</option>
        <option value="false">false</option>
      </select>
    );
  }
  return (
    <div className="flex gap-1">
      {input === "text" && (
        <select
          aria-label={`${label}: match`}
          value={op}
          onChange={(event) =>
            onChange({ op: event.target.value === "eq" ? "eq" : "contains", value })
          }
          className={cx(INPUT, "w-auto min-w-0")}
        >
          <option value="contains">contains</option>
          <option value="eq">equals</option>
        </select>
      )}
      <input
        aria-label={label}
        type={input === "date" ? "date" : "text"}
        inputMode={input === "number" ? "decimal" : undefined}
        placeholder={PLACEHOLDER[input]}
        value={value}
        onChange={(event) => onChange({ op, value: event.target.value })}
        className={INPUT}
      />
    </div>
  );
}
