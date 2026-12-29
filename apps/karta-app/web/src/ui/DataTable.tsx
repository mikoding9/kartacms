/**
 * The panel's list table (D-143): TanStack Table for the state, drawn with the
 * theme and the Base UI kit. Sortable headers, a search box, filters, paging, a
 * column menu kept per browser, and the view (search, sort, filters, page,
 * page size) in the URL so links and Back keep it.
 *
 * - `mode="server"`: the page fetches with `view.query()` and passes the rows
 *   of the page and `total`; the table only draws and reports changes.
 * - `mode="client"`: the page passes every row; the table searches, filters,
 *   sorts and pages them itself.
 *
 * With `selectable`, a checkbox column picks rows of the page and a bar above
 * the table offers the page's bulk actions (D-145). The choice is cleared when
 * the page, sort, search or filters change.
 */
import { Menu } from "@base-ui/react/menu";
import {
  type ColumnDef,
  type ColumnVisibilityState,
  columnVisibilityFeature,
  createPaginatedRowModel,
  createSortedRowModel,
  flexRender,
  type RowData,
  type RowSelectionState,
  rowPaginationFeature,
  rowSelectionFeature,
  rowSortingFeature,
  type SortingState,
  sortFn_alphanumeric,
  sortFn_basic,
  sortFn_datetime,
  sortFn_text,
  tableFeatures,
  useTable,
} from "@tanstack/react-table";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import {
  LuArrowDown,
  LuArrowUp,
  LuArrowUpDown,
  LuCheck,
  LuChevronLeft,
  LuChevronRight,
  LuChevronsLeft,
  LuChevronsRight,
  LuColumns3,
  LuSearch,
} from "react-icons/lu";
import { useLocation, useSearch } from "wouter";
import { Checkbox, IconButton, Input, Select, type SelectOption } from "./controls.tsx";
import { Button, EmptyState } from "./index.tsx";
import { TableSkeleton } from "./skeleton.tsx";

/** What a column may say about itself to the table, besides TanStack's own options. */
interface TableColumnMeta {
  /** Classes for the column's cells (`td`). */
  className?: string | undefined;
  /** The column's name in the column menu, when its header is not a string. */
  label?: string | undefined;
}

/**
 * The TanStack features every table uses (v9 registers them explicitly): sorting,
 * paging, column visibility and row selection, with the row models and sort
 * functions client mode needs. Server mode sets `manualSorting` and
 * `manualPagination`, so the same features only hold its state.
 */
const features = tableFeatures({
  rowSortingFeature,
  rowPaginationFeature,
  columnVisibilityFeature,
  rowSelectionFeature,
  sortedRowModel: createSortedRowModel(),
  paginatedRowModel: createPaginatedRowModel(),
  // "auto" picks one of these from the column's values (dates, text, numbers).
  sortFns: {
    alphanumeric: sortFn_alphanumeric,
    text: sortFn_text,
    datetime: sortFn_datetime,
    basic: sortFn_basic,
  },
  columnMeta: {} as TableColumnMeta,
});

/** A column of a `DataTable`: pages declare their columns with this, not TanStack's types. */
// biome-ignore lint/suspicious/noExplicitAny: TanStack's column values differ per column.
export type TableColumn<T extends RowData> = ColumnDef<typeof features, T, any>;

const cx = (...classes: (string | false | null | undefined)[]) => classes.filter(Boolean).join(" ");

export const PAGE_SIZES = [25, 50, 100] as const;
const DEFAULT_SIZE = 50;

// ---------------------------------------------------------------------------
// The view, kept in the URL

export interface TableView {
  /** The search text. */
  q: string;
  /** A column id, `-` in front for descending (the API's `sort`, D-143). */
  sort: string;
  /** 1-based. */
  page: number;
  size: number;
  /** Filter key → value; "" when the filter is off. */
  filters: Record<string, string>;
}

export interface TableViewDefaults {
  /** The default sort; "" keeps the rows in the order they came. */
  sort: string;
  size?: number | undefined;
  /** The filter keys this view reads from the URL. */
  filters?: string[] | undefined;
}

export interface TableViewHandle {
  view: TableView;
  defaults: TableViewDefaults;
  /** Changes the view; a change of search, sort, filter or size goes back to page 1. */
  update: (
    patch: Partial<Omit<TableView, "filters">> & { filters?: Record<string, string> },
  ) => void;
  /** Search and every filter off; sort and size kept. */
  clear: () => void;
  /** True while a search or a filter narrows the list. */
  narrowed: boolean;
  /** The API's list query (D-143): `limit`, `offset`, `sort`, `q` and the filters. */
  query: (extra?: Record<string, string | undefined>) => string;
}

/**
 * The table's view, read from and written to the URL (`?q=&sort=&page=&size=`
 * and each filter key). Defaults are left out of the URL; changes replace the
 * history entry, so Back leaves the page instead of undoing each keystroke.
 */
export function useTableView(defaults: TableViewDefaults): TableViewHandle {
  const search = useSearch();
  const [path, navigate] = useLocation();
  const defaultSize = defaults.size ?? DEFAULT_SIZE;
  const filterKeys = defaults.filters ?? [];

  const params = new URLSearchParams(search);
  const size = Number(params.get("size"));
  const page = Number(params.get("page"));
  const view: TableView = {
    q: params.get("q") ?? "",
    sort: params.get("sort") || defaults.sort,
    page: Number.isInteger(page) && page > 1 ? page : 1,
    size: (PAGE_SIZES as readonly number[]).includes(size) ? size : defaultSize,
    filters: Object.fromEntries(filterKeys.map((key) => [key, params.get(key) ?? ""])),
  };

  const write = (next: TableView) => {
    const out = new URLSearchParams(search);
    const set = (key: string, value: string, fallback: string) => {
      if (value === fallback) out.delete(key);
      else out.set(key, value);
    };
    set("q", next.q, "");
    set("sort", next.sort, defaults.sort);
    set("page", String(next.page), "1");
    set("size", String(next.size), String(defaultSize));
    for (const key of filterKeys) set(key, next.filters[key] ?? "", "");
    const query = out.toString();
    navigate(query ? `${path}?${query}` : path, { replace: true });
  };

  const narrowed = view.q !== "" || Object.values(view.filters).some((value) => value !== "");

  return {
    view,
    defaults,
    narrowed,
    update(patch) {
      const resets =
        patch.q !== undefined ||
        patch.sort !== undefined ||
        patch.size !== undefined ||
        patch.filters !== undefined;
      write({
        ...view,
        ...patch,
        filters: { ...view.filters, ...patch.filters },
        page: patch.page ?? (resets ? 1 : view.page),
      });
    },
    clear() {
      write({
        ...view,
        q: "",
        page: 1,
        filters: Object.fromEntries(filterKeys.map((key) => [key, ""])),
      });
    },
    query(extra = {}) {
      const out = new URLSearchParams();
      out.set("limit", String(view.size));
      out.set("offset", String((view.page - 1) * view.size));
      if (view.sort) out.set("sort", view.sort);
      if (view.q.trim()) out.set("q", view.q.trim());
      for (const [key, value] of Object.entries(view.filters)) if (value) out.set(key, value);
      for (const [key, value] of Object.entries(extra))
        if (value !== undefined) out.set(key, value);
      return out.toString();
    },
  };
}

const toSorting = (sort: string): SortingState =>
  sort ? [{ id: sort.replace(/^-/, ""), desc: sort.startsWith("-") }] : [];

// ---------------------------------------------------------------------------
// Column visibility, kept per browser

const hiddenKey = (id: string) => `karta.table.${id}.hidden`;

/** Hidden columns of table `id`, kept in localStorage (D-145). */
export function useHiddenColumns(id: string, defaultHidden: string[] = []) {
  const [hidden, setHidden] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem(hiddenKey(id));
      if (raw === null) return defaultHidden;
      const stored = JSON.parse(raw);
      return Array.isArray(stored) ? stored.filter((item) => typeof item === "string") : [];
    } catch {
      return defaultHidden;
    }
  });
  const toggle = (column: string, visible: boolean) => {
    setHidden((current) => {
      const next = visible ? current.filter((item) => item !== column) : [...current, column];
      try {
        localStorage.setItem(hiddenKey(id), JSON.stringify(next));
      } catch {
        // Private mode or full storage: the choice lasts for this page only.
      }
      return next;
    });
  };
  return [hidden, toggle] as const;
}

// ---------------------------------------------------------------------------
// The table

export interface TableFilter<T> {
  /** The URL key and the API parameter, e.g. "status". */
  id: string;
  /** Names the select, e.g. "Status". */
  label: string;
  options: SelectOption[];
  /** Client mode: the row's value, or values, to match against the chosen option. */
  value?: ((row: T) => string | string[]) | undefined;
}

export interface DataTableProps<T extends RowData> {
  /** Keys the column menu's choice in the browser, e.g. "jobs". */
  id: string;
  /** The table's caption, read by screen readers, e.g. "Jobs". */
  label: string;
  columns: TableColumn<T>[];
  /** Server mode: the rows of the page. Client mode: every row. Undefined while loading. */
  rows: T[] | undefined;
  /** Server mode: rows that match, before paging. */
  total?: number | undefined;
  mode: "server" | "client";
  table: TableViewHandle;
  getRowId: (row: T) => string;
  /** Names each row for screen readers (and tests), e.g. the file name. */
  rowLabel?: ((row: T) => string) | undefined;
  filters?: TableFilter<T>[] | undefined;
  /** The search box's placeholder; no search box without it. */
  searchPlaceholder?: string | undefined;
  /** Client mode: the text the search looks in. */
  searchText?: ((row: T) => string) | undefined;
  /** Shown when there is nothing at all, before any search or filter. */
  empty: ReactNode;
  /** Words for "nothing matches", when the page can say more than that. */
  noMatchesText?: { title: string; body: string } | undefined;
  /** More controls beside the filters (a checkbox, a toggle). */
  toolbar?: ReactNode;
  /** Columns hidden until the user shows them from the column menu (D-145). */
  defaultHidden?: string[] | undefined;
  /** How many columns the loading skeleton draws. */
  skeletonColumns?: number | undefined;
  /** A checkbox per row, and the bulk bar while any is ticked (D-145). */
  selectable?: boolean | undefined;
  /** Which rows can be ticked, e.g. not yourself; every row when left out. */
  canSelect?: ((row: T) => boolean) | undefined;
  /** The bulk bar's buttons for the ticked rows; `clear` unticks them all. */
  bulkActions?: ((selected: T[], clear: () => void) => ReactNode) | undefined;
}

const SELECT_COLUMN = "select";

export function DataTable<T extends RowData>({
  id,
  label,
  columns,
  rows,
  total,
  mode,
  table: handle,
  getRowId,
  rowLabel,
  filters = [],
  searchPlaceholder,
  searchText,
  empty,
  noMatchesText,
  toolbar,
  skeletonColumns,
  defaultHidden,
  selectable = false,
  canSelect,
  bulkActions,
}: DataTableProps<T>) {
  const { view, update, clear, narrowed } = handle;
  const [rowSelection, setRowSelection] = useState<RowSelectionState>({});
  const clearSelection = () => setRowSelection({});

  // A new page, sort, search or filter shows other rows: the ticks go.
  const viewKey = JSON.stringify([view.page, view.size, view.sort, view.q, view.filters]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the view changes
  useEffect(() => setRowSelection({}), [viewKey]);

  const allColumns = useMemo(() => {
    if (!selectable) return columns;
    const select: TableColumn<T> = {
      id: SELECT_COLUMN,
      enableHiding: false,
      enableSorting: false,
      meta: { className: "w-10 pr-0" },
      header: ({ table }) => (
        <Checkbox
          aria-label="Select all on this page"
          checked={table.getIsAllPageRowsSelected()}
          indeterminate={table.getIsSomePageRowsSelected() && !table.getIsAllPageRowsSelected()}
          disabled={!table.getRowModel().rows.some((row) => row.getCanSelect())}
          onCheckedChange={(checked) => table.toggleAllPageRowsSelected(checked)}
        />
      ),
      cell: ({ row }) => (
        <Checkbox
          aria-label={`Select ${rowLabel?.(row.original) ?? row.id}`}
          checked={row.getIsSelected()}
          disabled={!row.getCanSelect()}
          onCheckedChange={(checked) => row.toggleSelected(checked)}
        />
      ),
    };
    return [select, ...columns];
  }, [selectable, columns, rowLabel]);
  const [hidden, toggleColumn] = useHiddenColumns(id, defaultHidden);
  const columnVisibility: ColumnVisibilityState = Object.fromEntries(
    hidden.map((key) => [key, false]),
  );

  // Client mode narrows the rows itself; TanStack sorts and pages what is left.
  const narrowedRows = useMemo(() => {
    if (mode === "server" || !rows) return rows;
    const text = view.q.trim().toLowerCase();
    return rows.filter((row) => {
      if (text && searchText && !searchText(row).toLowerCase().includes(text)) return false;
      return filters.every((filter) => {
        const chosen = view.filters[filter.id];
        if (!chosen || !filter.value) return true;
        const value = filter.value(row);
        return Array.isArray(value) ? value.includes(chosen) : value === chosen;
      });
    });
  }, [mode, rows, view.q, view.filters, filters, searchText]);

  const client = mode === "client";
  const table = useTable({
    features,
    data: narrowedRows ?? [],
    columns: allColumns,
    getRowId,
    enableRowSelection: selectable ? (row) => canSelect?.(row.original) ?? true : false,
    onRowSelectionChange: setRowSelection,
    defaultColumn: { enableSorting: false },
    state: {
      sorting: toSorting(view.sort),
      pagination: { pageIndex: view.page - 1, pageSize: view.size },
      columnVisibility,
      rowSelection,
    },
    // The page is in the URL, and `update` resets it. TanStack's own reset sets
    // state on every re-sort; `sorting` is a new array each render, so it would loop.
    autoResetPageIndex: false,
    manualSorting: !client,
    manualPagination: !client,
    rowCount: client ? (narrowedRows?.length ?? 0) : (total ?? rows?.length ?? 0),
  });

  // A server answer without `total` (an older server) counts what it sent.
  const matches = client ? (narrowedRows?.length ?? 0) : (total ?? rows?.length ?? 0);
  const pageCount = Math.max(1, Math.ceil(matches / view.size));

  // A page past the end (rows deleted, a smaller list) moves to the last page.
  const updateRef = useRef(update);
  updateRef.current = update;
  const pastEnd = rows !== undefined && view.page > pageCount;
  useEffect(() => {
    if (pastEnd) updateRef.current({ page: pageCount });
  }, [pastEnd, pageCount]);

  const nothingAtAll = rows !== undefined && matches === 0 && !narrowed;
  const noMatches = rows !== undefined && matches === 0 && narrowed;
  const hideable = table.getAllLeafColumns().filter((column) => column.getCanHide());
  // Only rows still shown count: a deleted row drops out of the choice.
  const selected = selectable
    ? table
        .getRowModel()
        .rows.filter((row) => row.getIsSelected())
        .map((row) => row.original)
    : [];

  return (
    <div className="space-y-3">
      {(toolbar || !nothingAtAll) &&
        (searchPlaceholder || filters.length > 0 || toolbar || hideable.length > 0) && (
          <div className="flex flex-wrap items-end gap-2">
            {searchPlaceholder && !nothingAtAll && (
              <SearchBox
                value={view.q}
                placeholder={searchPlaceholder}
                label={`Search ${label.toLowerCase()}`}
                onChange={(q) => update({ q })}
              />
            )}
            {(nothingAtAll ? [] : filters).map((filter) => (
              <Select
                key={filter.id}
                aria-label={filter.label}
                className="!w-auto min-w-36"
                value={view.filters[filter.id] ?? ""}
                onValueChange={(value) => update({ filters: { [filter.id]: value } })}
                options={[{ value: "", label: `${filter.label}: all` }, ...filter.options]}
              />
            ))}
            {toolbar}
            {hideable.length > 1 && !nothingAtAll && (
              <div className="ml-auto">
                <ColumnMenu
                  columns={hideable.map((column) => ({
                    id: column.id,
                    label:
                      column.columnDef.meta?.label ??
                      (typeof column.columnDef.header === "string"
                        ? column.columnDef.header
                        : column.id),
                    visible: column.getIsVisible(),
                  }))}
                  onToggle={toggleColumn}
                />
              </div>
            )}
          </div>
        )}

      {selected.length > 0 && (
        <div
          role="toolbar"
          aria-label="Bulk actions"
          className="sticky top-0 z-[2] flex flex-wrap items-center gap-2 rounded-lg border border-primary-200 bg-primary-50 px-3 py-2 text-sm text-primary-900 shadow-sm"
        >
          <span className="font-medium" aria-live="polite">
            {NUMBER.format(selected.length)} selected
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {bulkActions?.(selected, clearSelection)}
          </div>
          <Button variant="ghost" className="ml-auto" onClick={clearSelection}>
            Clear selection
          </Button>
        </div>
      )}

      {rows === undefined ? (
        <TableSkeleton label={`Loading ${label.toLowerCase()}`} columns={skeletonColumns} />
      ) : nothingAtAll ? (
        empty
      ) : noMatches ? (
        <EmptyState
          title={noMatchesText?.title ?? "No matches"}
          action={
            <Button onClick={clear}>
              Clear {view.q && Object.values(view.filters).every((v) => !v) ? "search" : "filters"}
            </Button>
          }
        >
          {noMatchesText?.body ?? "Nothing matches the search or filters."}
        </EmptyState>
      ) : (
        <>
          <div className="relative max-h-[calc(100vh-14rem)] min-h-40 overflow-auto rounded-lg border border-neutral-200 bg-surface">
            <table className="w-full text-left text-sm">
              <caption className="sr-only">{label}</caption>
              <thead className="sticky top-0 z-[1] border-b border-neutral-200 bg-neutral-50 text-xs font-medium tracking-wide text-neutral-600 uppercase shadow-[0_1px_0_var(--color-neutral-200)]">
                {table.getHeaderGroups().map((group) => (
                  <tr key={group.id}>
                    {group.headers.map((header) => {
                      const sorted = header.column.getIsSorted();
                      const content = header.isPlaceholder
                        ? null
                        : flexRender(header.column.columnDef.header, header.getContext());
                      return (
                        <th
                          key={header.id}
                          scope="col"
                          className="px-4 py-2.5 whitespace-nowrap"
                          aria-sort={
                            sorted === "asc"
                              ? "ascending"
                              : sorted === "desc"
                                ? "descending"
                                : undefined
                          }
                        >
                          {header.column.getCanSort() ? (
                            <button
                              type="button"
                              className="-mx-1 inline-flex items-center gap-1 rounded px-1 uppercase hover:text-neutral-900 focus-visible:outline-2 focus-visible:outline-primary-600"
                              onClick={() => {
                                const desc = sorted
                                  ? sorted === "asc"
                                  : header.column.columnDef.sortDescFirst === true;
                                update({ sort: `${desc ? "-" : ""}${header.column.id}` });
                              }}
                            >
                              {content}
                              {sorted === "asc" ? (
                                <LuArrowUp className="size-3.5" aria-hidden />
                              ) : sorted === "desc" ? (
                                <LuArrowDown className="size-3.5" aria-hidden />
                              ) : (
                                <LuArrowUpDown className="size-3.5 opacity-40" aria-hidden />
                              )}
                            </button>
                          ) : (
                            content
                          )}
                        </th>
                      );
                    })}
                  </tr>
                ))}
              </thead>
              <tbody className="divide-y divide-neutral-100">
                {table.getRowModel().rows.map((row) => (
                  <tr
                    key={row.id}
                    aria-label={rowLabel?.(row.original)}
                    aria-selected={selectable ? row.getIsSelected() : undefined}
                    className={cx(
                      "hover:bg-neutral-50",
                      row.getIsSelected() && "bg-primary-50/60 hover:bg-primary-50",
                    )}
                  >
                    {row.getVisibleCells().map((cell) => (
                      <td
                        key={cell.id}
                        className={cx("px-4 py-2.5", cell.column.columnDef.meta?.className)}
                      >
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pager
            page={view.page}
            pageCount={pageCount}
            size={view.size}
            matches={matches}
            shown={table.getRowModel().rows.length}
            onPage={(page) => update({ page })}
            onSize={(size) => update({ size })}
          />
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Parts

/** The search box: typing waits 300 ms before it changes the view. Also for a page's own toolbar. */
export function SearchBox({
  value,
  placeholder,
  label,
  onChange,
}: {
  value: string;
  placeholder: string;
  label: string;
  onChange: (value: string) => void;
}) {
  const [text, setText] = useState(value);
  const changeRef = useRef(onChange);
  changeRef.current = onChange;
  useEffect(() => setText(value), [value]);
  useEffect(() => {
    if (text === value) return;
    const timer = setTimeout(() => changeRef.current(text), 300);
    return () => clearTimeout(timer);
  }, [text, value]);
  return (
    <div className="relative w-full sm:w-64">
      <LuSearch
        className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-neutral-400"
        aria-hidden
      />
      <Input
        type="search"
        aria-label={label}
        placeholder={placeholder}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") onChange(text);
        }}
        className="pl-8"
      />
    </div>
  );
}

const MENU_ITEM =
  "grid cursor-default grid-cols-[1rem_1fr] items-center gap-2 py-1.5 pr-3 pl-2 text-sm outline-none " +
  "select-none data-highlighted:bg-neutral-100";

export function ColumnMenu({
  columns,
  onToggle,
}: {
  columns: { id: string; label: string; visible: boolean }[];
  onToggle: (id: string, visible: boolean) => void;
}) {
  const visibleCount = columns.filter((column) => column.visible).length;
  return (
    <Menu.Root>
      <Menu.Trigger
        className={cx(
          "inline-flex items-center gap-1.5 rounded-md border border-neutral-300 bg-surface px-3 py-1.5 text-sm font-medium text-neutral-800",
          "hover:bg-neutral-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-600",
        )}
      >
        <LuColumns3 className="size-4" aria-hidden />
        Columns
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner sideOffset={6} align="end" className="z-50 outline-none">
          <Menu.Popup className="max-h-[min(24rem,var(--available-height))] min-w-44 overflow-y-auto rounded-md border border-neutral-200 bg-surface py-1 text-neutral-900 shadow-lg outline-none">
            {columns.map((column) => (
              <Menu.CheckboxItem
                key={column.id}
                checked={column.visible}
                // The last visible column stays: a table needs one.
                disabled={column.visible && visibleCount === 1}
                onCheckedChange={(checked) => onToggle(column.id, checked)}
                className={cx(MENU_ITEM, "data-disabled:text-neutral-400")}
              >
                <Menu.CheckboxItemIndicator className="col-start-1">
                  <LuCheck className="size-4" aria-hidden />
                </Menu.CheckboxItemIndicator>
                <span className="col-start-2">{column.label}</span>
              </Menu.CheckboxItem>
            ))}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

const NUMBER = new Intl.NumberFormat("en");

/** "1–50 of 1,234", the page size and the page buttons. Also under a list that is no table. */
export function Pager({
  page,
  pageCount,
  size,
  matches,
  shown,
  onPage,
  onSize,
  unit = "Rows",
}: {
  /** What a page holds, e.g. "Maps": "Maps per page". */
  unit?: string | undefined;
  page: number;
  pageCount: number;
  size: number;
  matches: number;
  shown: number;
  onPage: (page: number) => void;
  onSize: (size: number) => void;
}) {
  const first = matches === 0 ? 0 : (page - 1) * size + 1;
  const last = (page - 1) * size + shown;
  return (
    <nav
      aria-label="Pages"
      className="flex flex-wrap items-center justify-between gap-3 text-sm text-neutral-600"
    >
      <p aria-live="polite">
        {NUMBER.format(first)}–{NUMBER.format(last)} of {NUMBER.format(matches)}
      </p>
      <div className="flex items-center gap-3">
        <div className="flex items-center gap-2">
          <span aria-hidden>{unit} per page</span>
          <Select
            aria-label={`${unit} per page`}
            className="!w-20"
            value={String(size)}
            onValueChange={(value) => onSize(Number(value))}
            options={PAGE_SIZES.map((option) => ({ value: String(option), label: String(option) }))}
          />
        </div>
        <span>
          Page {NUMBER.format(page)} of {NUMBER.format(pageCount)}
        </span>
        <div className="flex items-center">
          <IconButton label="First page" disabled={page <= 1} onClick={() => onPage(1)}>
            <LuChevronsLeft className="size-4" aria-hidden />
          </IconButton>
          <IconButton label="Previous page" disabled={page <= 1} onClick={() => onPage(page - 1)}>
            <LuChevronLeft className="size-4" aria-hidden />
          </IconButton>
          <IconButton
            label="Next page"
            disabled={page >= pageCount}
            onClick={() => onPage(page + 1)}
          >
            <LuChevronRight className="size-4" aria-hidden />
          </IconButton>
          <IconButton
            label="Last page"
            disabled={page >= pageCount}
            onClick={() => onPage(pageCount)}
          >
            <LuChevronsRight className="size-4" aria-hidden />
          </IconButton>
        </div>
      </div>
    </nav>
  );
}
