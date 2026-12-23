/**
 * Layer detail › Data: the rows as a TanStack table (D-153). The item API pages by
 * cursor and the Data tab loads more as the table scrolls, so the table only
 * lays the rows out: column widths (dragged, double-click resets, kept per layer),
 * hidden columns (the shared Columns menu), density, a sticky header and a
 * sticky feature id. A header asks for the rows sorted by its column where the
 * server says they can be, and else says why not (D-164).
 *
 * The rows are one keyboard stop (a grid): ↑/↓ move the selection, Home/End jump,
 * E edits the selected row and Esc clears it. The headers are another: ←/→ move
 * between them, Enter sorts. The Data tab owns the selection and the sorting.
 */
import { attributeKind } from "@karta/job-types/row-rule";
import {
  type ColumnDef,
  type ColumnSizingState,
  columnResizingFeature,
  columnSizingFeature,
  columnVisibilityFeature,
  flexRender,
  tableFeatures,
  useTable,
} from "@tanstack/react-table";
import { type KeyboardEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { IconType } from "react-icons";
import {
  LuArrowDown,
  LuArrowUp,
  LuArrowUpDown,
  LuBraces,
  LuCalendar,
  LuCircleDot,
  LuFingerprint,
  LuHash,
  LuKeyRound,
  LuPentagon,
  LuSpline,
  LuToggleLeft,
  LuType,
} from "react-icons/lu";
import type { ItemRow, ItemSorting, LayerAttribute } from "../api/types.ts";
import type { FieldView } from "../fields/format.ts";
import { Tooltip } from "../ui/index.tsx";
import type { Density } from "./dataPrefs.ts";
import { showValue } from "./fieldText.ts";
import { type Sort, sortProblem } from "./items.ts";
import { cx } from "./shared.tsx";

const features = tableFeatures({
  columnVisibilityFeature,
  columnSizingFeature,
  columnResizingFeature,
});

// biome-ignore lint/suspicious/noExplicitAny: a column's value type varies per column.
type Column = ColumnDef<typeof features, FeatureRow, any>;

/** A row with the key the Data tab selects it by. */
export interface FeatureRow {
  key: string;
  index: number;
  row: ItemRow;
}

export const GEOMETRY_COLUMN = "_geometry";
const GEOMETRY_WIDTH = 40;
const DEFAULT_WIDTH = 160;
const ID_WIDTH = 96;

const KIND_ICON: Record<string, IconType> = {
  text: LuType,
  number: LuHash,
  boolean: LuToggleLeft,
  date: LuCalendar,
  timestamp: LuCalendar,
  timestamptz: LuCalendar,
  uuid: LuFingerprint,
};

function typeIcon(attribute: LayerAttribute): IconType {
  return KIND_ICON[attributeKind(attribute.type)] ?? LuBraces;
}

export const isNumeric = (attribute: LayerAttribute) => attributeKind(attribute.type) === "number";

export function GeometryIcon({ type, className }: { type: string | null; className?: string }) {
  const Icon = !type
    ? null
    : type.includes("Polygon")
      ? LuPentagon
      : type.includes("LineString")
        ? LuSpline
        : LuCircleDot;
  return Icon ? (
    <Icon className={cx("size-3.5 text-neutral-500", className)} aria-hidden />
  ) : (
    <span className="text-xs text-neutral-400" aria-hidden>
      –
    </span>
  );
}

export function FeatureTable({
  attributes,
  fields,
  featureId,
  rows,
  hidden,
  widths,
  onWidths,
  density,
  sorting,
  sort,
  onSort,
  selectedKey,
  onSelect,
  onHover,
  onMove,
  onEdit,
  onClear,
  footer,
}: {
  /** In display order, the feature id first. */
  attributes: LayerAttribute[];
  /** How each attribute is named and shown (D-158). */
  fields: readonly FieldView[];
  featureId: string | null;
  rows: FeatureRow[];
  hidden: string[];
  widths: ColumnSizingState;
  onWidths: (widths: ColumnSizingState) => void;
  density: Density;
  /** What can be sorted by, from the page; undefined until one has loaded. */
  sorting: ItemSorting | undefined;
  sort: Sort | null;
  onSort: (name: string) => void;
  selectedKey: string | null;
  onSelect: (row: FeatureRow) => void;
  onHover: (row: FeatureRow | null) => void;
  /** Move the selection by `delta` rows; `Infinity` and `-Infinity` jump to the ends. */
  onMove: (delta: number) => void;
  onEdit: () => void;
  onClear: () => void;
  /** Under the rows, inside the scroll area: loading, "Load more", the end. */
  footer?: ReactNode;
}) {
  const columns = useMemo<Column[]>(() => {
    const byName = new Map(fields.map((field) => [field.name, field]));
    return [
      {
        id: GEOMETRY_COLUMN,
        header: () => <span className="sr-only">Geometry</span>,
        size: GEOMETRY_WIDTH,
        enableResizing: false,
        enableHiding: false,
        cell: ({ row }) => (
          <span className="flex justify-center" title={row.original.row.geometryType ?? "null"}>
            <GeometryIcon type={row.original.row.geometryType} />
            <span className="sr-only">{row.original.row.geometryType ?? "null"}</span>
          </span>
        ),
      },
      ...attributes.map<Column>((attribute) => {
        const isId = attribute.name === featureId;
        const field = byName.get(attribute.name);
        return {
          id: attribute.name,
          accessorFn: (feature: FeatureRow) => feature.row.properties[attribute.name],
          size: isId ? ID_WIDTH : DEFAULT_WIDTH,
          minSize: 56,
          enableHiding: !isId,
          // Drawn by HeaderButton, not here: a new header function would remount it on
          // each sort and lose the focus.
          header: attribute.name,
          meta: { numeric: isNumeric(attribute), attribute, label: field?.label },
          cell: ({ getValue }) => <CellValue value={getValue()} field={field} />,
        };
      }),
    ];
  }, [attributes, fields, featureId]);

  const columnVisibility = useMemo(
    () => Object.fromEntries(hidden.map((name) => [name, false])),
    [hidden],
  );

  const table = useTable({
    features,
    data: rows,
    columns,
    getRowId: (feature) => feature.key,
    columnResizeMode: "onChange",
    state: { columnSizing: widths, columnVisibility },
    onColumnSizingChange: (updater) =>
      onWidths(typeof updater === "function" ? updater(widths) : updater),
  });

  // Keep the selected row in view as the keyboard (or the map) moves it.
  const scrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!selectedKey) return;
    const element = scrollRef.current?.querySelector<HTMLElement>(
      `[data-key="${CSS.escape(selectedKey)}"]`,
    );
    element?.scrollIntoView?.({ block: "nearest" });
  }, [selectedKey]);

  // Another order starts at its first row.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the sorting changes.
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [sort?.attr, sort?.desc]);

  // The headers are one tab stop: the last one focused, or the first.
  const [headerStop, setHeaderStop] = useState<string | null>(null);
  const onHeaderKeyDown = (event: KeyboardEvent<HTMLTableRowElement>) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (step === 0) return;
    const buttons = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-header]")];
    const target = buttons[buttons.indexOf(event.target as HTMLElement) + step];
    if (!target) return;
    event.preventDefault();
    target.focus();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const keys: Record<string, () => void> = {
      ArrowDown: () => onMove(1),
      ArrowUp: () => onMove(-1),
      Home: () => onMove(-Infinity),
      End: () => onMove(Infinity),
      e: onEdit,
      E: onEdit,
      Escape: onClear,
    };
    const action = keys[event.key];
    if (!action || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    action();
  };

  const pad = density === "compact" ? "py-1" : "py-2";
  const visible = table.getVisibleLeafColumns();
  const headerIds = visible.map((column) => column.id).filter((id) => id !== GEOMETRY_COLUMN);
  const tabStop = headerStop && headerIds.includes(headerStop) ? headerStop : headerIds[0];
  // The geometry and the feature id stay put while the table scrolls sideways.
  const stickyLeft = (id: string): number | undefined =>
    id === GEOMETRY_COLUMN ? 0 : id === featureId ? GEOMETRY_WIDTH : undefined;
  const rowDomId = (key: string) => `feature-row-${key.replace(/[^\w-]/g, "_")}`;

  return (
    <div ref={scrollRef} className="min-h-0 flex-1 overflow-auto">
      <table
        // biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: the WAI-ARIA grid pattern on a table: one keyboard stop whose rows are selected with the arrow keys.
        role="grid"
        aria-label="Rows"
        aria-rowcount={-1}
        tabIndex={0}
        onKeyDown={onKeyDown}
        aria-activedescendant={selectedKey ? rowDomId(selectedKey) : undefined}
        className="table-fixed border-separate border-spacing-0 text-left text-sm focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary-600"
        style={{ width: "100%", minWidth: table.getTotalSize() }}
      >
        <thead className="sticky top-0 z-[2] text-xs font-medium tracking-wide text-neutral-600 uppercase">
          {table.getHeaderGroups().map((group) => (
            <tr key={group.id} onKeyDown={onHeaderKeyDown}>
              {group.headers.map((header) => {
                const left = stickyLeft(header.column.id);
                const meta = header.column.columnDef.meta as ColumnMeta | undefined;
                const sorted = sort?.attr === header.column.id ? sort : null;
                // The sorted column stays clickable, so its sorting can be taken away.
                const sortable =
                  sorted !== null || sorting?.columns.includes(header.column.id) === true;
                return (
                  <th
                    key={header.id}
                    scope="col"
                    aria-sort={
                      sorted
                        ? sorted.desc
                          ? "descending"
                          : "ascending"
                        : sortable
                          ? "none"
                          : undefined
                    }
                    style={{ width: header.getSize(), left }}
                    className={cx(
                      "relative border-b border-neutral-200 bg-neutral-50 px-3 py-2 whitespace-nowrap",
                      left !== undefined && "sticky z-[1]",
                      meta?.numeric && "text-right",
                    )}
                  >
                    {meta ? (
                      <HeaderButton
                        attribute={meta.attribute}
                        label={meta.label}
                        isId={meta.attribute.name === featureId}
                        sorted={sorted}
                        problem={sortable ? null : sortProblem(meta.attribute, sorting)}
                        disabled={!sortable}
                        tabIndex={header.column.id === tabStop ? 0 : -1}
                        onFocus={() => setHeaderStop(header.column.id)}
                        onSort={() => onSort(header.column.id)}
                      />
                    ) : (
                      flexRender(header.column.columnDef.header, header.getContext())
                    )}
                    {header.column.getCanResize() && (
                      <div
                        aria-hidden
                        onMouseDown={header.getResizeHandler()}
                        onTouchStart={header.getResizeHandler()}
                        onDoubleClick={() => header.column.resetSize()}
                        title="Drag to resize; double-click to reset"
                        className={cx(
                          "absolute top-0 right-0 h-full w-1.5 cursor-col-resize touch-none select-none",
                          header.column.getIsResizing() ? "bg-primary-500" : "hover:bg-neutral-300",
                        )}
                      />
                    )}
                  </th>
                );
              })}
              {/* Takes the width left over, so resizing never stretches the others. */}
              <th aria-hidden className="border-b border-neutral-200 bg-neutral-50" />
            </tr>
          ))}
        </thead>
        <tbody>
          {table.getRowModel().rows.map((row) => {
            const feature = row.original;
            const selected = feature.key === selectedKey;
            return (
              <tr
                key={row.id}
                id={rowDomId(feature.key)}
                data-key={feature.key}
                aria-selected={selected}
                onClick={() => onSelect(feature)}
                onMouseEnter={() => onHover(feature)}
                onMouseLeave={() => onHover(null)}
                className="group cursor-pointer"
              >
                {row.getVisibleCells().map((cell) => {
                  const left = stickyLeft(cell.column.id);
                  const meta = cell.column.columnDef.meta as ColumnMeta | undefined;
                  return (
                    <td
                      key={cell.id}
                      style={{ left }}
                      className={cx(
                        "truncate border-b border-neutral-100 px-3",
                        pad,
                        left !== undefined && "sticky z-[1]",
                        meta?.numeric && "text-right tabular-nums",
                        selected ? "bg-primary-50" : "bg-surface group-hover:bg-neutral-50",
                      )}
                    >
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </td>
                  );
                })}
                <td
                  aria-hidden
                  className={cx(
                    "border-b border-neutral-100",
                    selected ? "bg-primary-50" : "group-hover:bg-neutral-50",
                  )}
                />
              </tr>
            );
          })}
        </tbody>
      </table>
      {visible.length > 0 && footer}
    </div>
  );
}

interface ColumnMeta {
  numeric: boolean;
  attribute: LayerAttribute;
  label: string | undefined;
}

/**
 * A column's name, which sorts by it. One that cannot be sorted is a disabled
 * button that can still take the focus, so its tooltip can say why.
 */
function HeaderButton({
  attribute,
  label,
  isId,
  sorted,
  problem,
  disabled,
  tabIndex,
  onFocus,
  onSort,
}: {
  attribute: LayerAttribute;
  label: string | undefined;
  isId: boolean;
  sorted: Sort | null;
  problem: string | null;
  disabled: boolean;
  tabIndex: number;
  onFocus: () => void;
  onSort: () => void;
}) {
  const Icon = isId ? LuKeyRound : typeIcon(attribute);
  const Arrow = sorted ? (sorted.desc ? LuArrowDown : LuArrowUp) : LuArrowUpDown;
  return (
    <Tooltip
      label={
        <>
          <span className="block">{`${attribute.name} · ${attribute.type}`}</span>
          {problem && <span className="block font-normal">{problem}</span>}
        </>
      }
    >
      <button
        type="button"
        data-header
        tabIndex={tabIndex}
        aria-disabled={disabled || undefined}
        aria-description={problem ?? undefined}
        onFocus={onFocus}
        onClick={() => {
          if (!disabled) onSort();
        }}
        className={cx(
          "group/head inline-flex max-w-full min-w-0 items-center gap-1.5 rounded align-bottom focus-visible:outline-2 focus-visible:outline-primary-600",
          disabled ? "cursor-default" : "cursor-pointer hover:text-neutral-900",
        )}
      >
        <Icon
          className={cx("size-3 shrink-0", isId ? "text-primary-600" : "text-neutral-400")}
          aria-label={isId ? "Feature id" : undefined}
          aria-hidden={isId ? undefined : true}
        />
        <span className={cx("truncate normal-case", !label && "font-mono")}>
          {label ?? attribute.name}
        </span>
        {!disabled && (
          <Arrow
            className={cx(
              "size-3 shrink-0",
              sorted
                ? "text-primary-600"
                : "opacity-30 group-hover/head:opacity-100 group-focus-visible/head:opacity-100",
            )}
            aria-hidden
          />
        )}
      </button>
    </Tooltip>
  );
}

function CellValue({ value, field }: { value: unknown; field: FieldView | undefined }) {
  const cell = showValue(value, field);
  const title = cell.stored ?? cell.text;
  if (cell.href) {
    return (
      // Opening a link must not select its row. The table is one keyboard stop, so
      // the keyboard reaches the link in the feature panel instead.
      <a
        href={cell.href}
        target="_blank"
        rel="noopener noreferrer"
        tabIndex={-1}
        title={title}
        onClick={(event) => event.stopPropagation()}
        className="text-link underline"
      >
        {cell.text}
      </a>
    );
  }
  return (
    <span
      className={cx(cell.isNull ? "text-neutral-400 italic" : "text-neutral-900")}
      title={title}
    >
      {cell.text}
    </span>
  );
}
