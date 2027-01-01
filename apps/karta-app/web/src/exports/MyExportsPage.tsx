/**
 * Files › Exports (/files/exports, every signed-in user, D-100, D-141): the caller's exports with
 * status and progress, polled while any is unfinished. Admins can show
 * everyone's. Download is a plain link to the API, which checks the caller and
 * redirects to a signed URL that names the file.
 */

import { useState } from "react";
import { LuCircleStop, LuDownload, LuTrash2 } from "react-icons/lu";
import { useSWRConfig } from "swr";
import { Link } from "wouter";
import {
  excerpt,
  JOB_STATUS_OPTIONS,
  JobStatusBadge,
  Time,
  usePolledSWR,
} from "../activity/shared.tsx";
import { ApiError, api } from "../api/client.ts";
import type { ExportJson } from "../api/types.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { FilesTabs } from "../files/FilesTabs.tsx";
import { BulkAction, runBulk } from "../ui/bulk.tsx";
import {
  Alert,
  Badge,
  Button,
  Checkbox,
  ConfirmDialog,
  DataTable,
  EmptyState,
  IconButton,
  PageHeader,
  ProgressBar,
  type TableColumn,
  type TableFilter,
  useTableView,
} from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { formatBytes } from "../uploads/uploadFile.ts";
import {
  crsLabel,
  exportsRefreshInterval,
  FORMATS,
  formatLabel,
  isExportActive,
  progressInExports,
} from "./formats.ts";

const toMessage = (error: unknown) =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

/**
 * Why a finished export has no Download. A layer that is deleted and one that is closed to
 * the person read the same: they may not learn which (D-223).
 */
const DOWNLOAD_BLOCKED: Record<NonNullable<ExportJson["downloadBlocked"]>, string> = {
  expired: "No download: it has expired. Export the layer again.",
  requester_gone: "No download: the person who asked for it was deleted.",
  layer_unavailable: "No download: the layer is deleted, or closed to you.",
  not_allowed: "No download: you may no longer export this layer.",
  access_changed:
    "No download: your access to this layer changed after the export was made. Export it again.",
};

const FILTERS: TableFilter<ExportJson>[] = [
  { id: "status", label: "Status", options: JOB_STATUS_OPTIONS },
  { id: "format", label: "Format", options: FORMATS.map(({ value, label }) => ({ value, label })) },
];

export function MyExportsPage() {
  const canAdminister = can(useCurrentUser(), "administer");
  const table = useTableView({ sort: "-created", filters: ["status", "format", "all"] });
  const all = canAdminister && table.view.filters.all === "true";
  const key = `/api/exports?${table.query({ all: all ? "true" : undefined })}`;
  const { data, error } = usePolledSWR<{ exports: ExportJson[]; total?: number }>(
    key,
    exportsRefreshInterval,
    {
      keepPreviousData: true,
      matchEvent: (event) => event.type === "export",
      progressIn: progressInExports,
    },
  );
  const { mutate } = useSWRConfig();
  const [deleting, setDeleting] = useState<ExportJson | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  async function cancel(item: ExportJson) {
    setBusy(item.id);
    try {
      await api<unknown>(`/api/exports/${encodeURIComponent(item.id)}/cancel`, { method: "POST" });
      await mutate(key);
    } catch (caught) {
      toast.error(toMessage(caught), "The export could not be cancelled");
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    if (!deleting) return;
    setBusy(deleting.id);
    try {
      await api<void>(`/api/exports/${encodeURIComponent(deleting.id)}`, { method: "DELETE" });
      await mutate(
        key,
        (current: { exports: ExportJson[]; total?: number } | undefined) =>
          current
            ? {
                exports: current.exports.filter((item) => item.id !== deleting.id),
                ...(current.total === undefined ? {} : { total: current.total - 1 }),
              }
            : current,
        { revalidate: true },
      );
      setDeleting(null);
      toast.success(`${deleting.filename} was deleted.`);
    } catch (caught) {
      toast.error(toMessage(caught), "The export could not be deleted");
      setDeleting(null);
    } finally {
      setBusy(null);
    }
  }

  const columns: TableColumn<ExportJson>[] = [
    {
      id: "layer",
      header: "Layer",
      enableHiding: false,
      // Wide enough for a title and for the line that says why there is no Download. With
      // everyone's exports there is one column more, and an admin can download each: the
      // title may wrap sooner, so that the table and its last buttons fit a laptop.
      meta: { className: all ? "min-w-24 align-top" : "min-w-40 align-top" },
      cell: ({ row: { original: item } }) => (
        <>
          {item.layer ? (
            <Link
              href={`/layers/${item.layer.id}`}
              className="font-medium text-link hover:underline"
            >
              {item.layer.title}
            </Link>
          ) : (
            // The reason below says the same, when there is one.
            item.downloadBlocked !== "layer_unavailable" && (
              <span className="text-neutral-500">Deleted, or closed to you</span>
            )
          )}
          {item.downloadBlocked && (
            <div className="text-xs text-neutral-600">{DOWNLOAD_BLOCKED[item.downloadBlocked]}</div>
          )}
          {item.stale && (
            <div className="mt-1">
              <span title="The layer's data changed after this export was made.">
                <Badge tone="amber">Data changed since</Badge>
              </span>
            </div>
          )}
        </>
      ),
    },
    ...(all
      ? [
          {
            id: "requestedBy",
            header: "Requested by",
            meta: { className: "align-top" },
            cell: ({ row }) => row.original.requestedBy?.name ?? "—",
          } satisfies TableColumn<ExportJson>,
        ]
      : []),
    {
      id: "format",
      header: "Format",
      accessorFn: (item) => item.format,
      enableSorting: true,
      meta: { className: "whitespace-nowrap align-top" },
      cell: ({ row: { original: item } }) => (
        <>
          {formatLabel(item.format)}
          <div className="text-xs text-neutral-500">{crsLabel(item.crs)}</div>
        </>
      ),
    },
    {
      id: "filters",
      header: "Filters",
      meta: { className: "max-w-xs text-neutral-700 align-top" },
      cell: ({ row: { original: item } }) => (
        <>
          {item.filtersText ?? <span className="text-neutral-500">All rows</span>}
          {item.attributes && (
            <div className="text-xs text-neutral-500">
              {item.attributes.length} {item.attributes.length === 1 ? "attribute" : "attributes"}
            </div>
          )}
        </>
      ),
    },
    {
      id: "status",
      header: "Status",
      meta: { className: "align-top" },
      cell: ({ row: { original: item } }) => (
        <div className="flex flex-col gap-1">
          <JobStatusBadge status={item.status} />
          {item.status === "running" && (
            <ProgressBar value={item.progress} label="Export progress" className="w-20" />
          )}
          {item.error && (
            <span className="text-xs text-red-700" title={item.error}>
              {excerpt(item.error, 60)}
            </span>
          )}
        </div>
      ),
    },
    {
      id: "size",
      header: "Size",
      accessorFn: (item) => item.size ?? -1,
      enableSorting: true,
      sortDescFirst: true,
      meta: { className: "whitespace-nowrap align-top" },
      cell: ({ row: { original: item } }) => (
        <>
          {item.size === null ? "—" : formatBytes(item.size)}
          {item.featureCount !== null && (
            <div className="text-xs text-neutral-500">
              {item.featureCount.toLocaleString()}{" "}
              {item.featureCount === 1 ? "feature" : "features"}
            </div>
          )}
        </>
      ),
    },
    {
      id: "created",
      header: "Created",
      accessorFn: (item) => item.createdAt,
      enableSorting: true,
      sortDescFirst: true,
      // The date and the time may take a line each, so that the table fits a laptop.
      meta: { className: "min-w-24 text-neutral-600 align-top" },
      cell: ({ row }) => <Time iso={row.original.createdAt} />,
    },
    {
      id: "expires",
      header: "Expires",
      accessorFn: (item) => item.expiresAt,
      enableSorting: true,
      meta: { className: "min-w-24 text-neutral-600 align-top" },
      cell: ({ row }) => <Time iso={row.original.expiresAt} />,
    },
    {
      id: "actions",
      header: () => <span className="sr-only">Actions</span>,
      enableHiding: false,
      meta: { className: "align-top" },
      cell: ({ row: { original: item } }) => (
        <div className="flex justify-end gap-1">
          {item.downloadable && (
            <a
              href={`/api/exports/${encodeURIComponent(item.id)}/download`}
              className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-sm font-medium text-link-strong hover:bg-primary-50"
              aria-label={`Download ${item.filename}`}
              title="Download"
            >
              <LuDownload className="size-4" aria-hidden />
              <span className="sr-only 2xl:not-sr-only">Download</span>
            </a>
          )}
          {isExportActive(item) && (
            <Button
              variant="ghost"
              className="px-2 py-1"
              busy={busy === item.id}
              aria-label={`Cancel ${item.filename}`}
              title="Cancel"
              onClick={() => void cancel(item)}
            >
              <LuCircleStop className="size-4" aria-hidden />
              <span className="sr-only 2xl:not-sr-only">Cancel</span>
            </Button>
          )}
          <IconButton label={`Delete ${item.filename}`} onClick={() => setDeleting(item)}>
            <LuTrash2 className="size-4" aria-hidden />
          </IconButton>
        </div>
      ),
    },
  ];

  return (
    <div>
      <PageHeader
        title="Files"
        description="Files exported from layers. Each is kept for a while, then deleted. The list updates while exports run."
      />
      <FilesTabs current="exports" />
      {error && !data ? (
        <Alert title="The exports could not be loaded">{error.message}</Alert>
      ) : (
        <DataTable
          id="exports"
          label="Exports"
          mode="server"
          table={table}
          columns={columns}
          rows={data?.exports}
          total={data?.total}
          getRowId={(item) => item.id}
          rowLabel={(item) => item.filename}
          filters={FILTERS}
          selectable
          bulkActions={(selected, clear) => (
            <BulkAction
              label="Delete"
              tone="danger"
              confirm={{
                title: `Delete ${selected.length === 1 ? "1 export" : `${selected.length} exports`}?`,
                body: "Their files are deleted now, and links to them stop working.",
                confirmLabel: "Delete exports",
              }}
              run={() =>
                runBulk(
                  selected,
                  (item) =>
                    api<void>(`/api/exports/${encodeURIComponent(item.id)}`, { method: "DELETE" }),
                  { past: "Deleted", verb: "delete", noun: ["export", "exports"] },
                  () => mutate(key),
                )
              }
              onDone={clear}
            />
          )}
          searchPlaceholder="Search file or layer"
          skeletonColumns={6}
          toolbar={
            canAdminister ? (
              <Checkbox
                checked={all}
                onCheckedChange={(checked) =>
                  table.update({ filters: { all: checked ? "true" : "" } })
                }
                label="Everyone"
                className="self-center"
              />
            ) : undefined
          }
          empty={
            <EmptyState title="No exports yet">
              Open a layer and choose Export to make a file of its data.
            </EmptyState>
          }
        />
      )}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && busy === null && setDeleting(null)}
        title="Delete this export?"
        confirmLabel="Delete export"
        tone="danger"
        busy={deleting !== null && busy === deleting.id}
        onConfirm={() => void remove()}
      >
        {deleting && (
          <p>
            <span className="font-mono">{deleting.filename}</span> can no longer be downloaded.
            {isExportActive(deleting) && " The export is cancelled."}
          </p>
        )}
      </ConfirmDialog>
    </div>
  );
}
