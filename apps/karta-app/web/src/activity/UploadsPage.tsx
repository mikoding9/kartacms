import { useId, useMemo, useState } from "react";
import { LuCircleStop, LuDownload, LuTrash2, LuUpload } from "react-icons/lu";
import { useSWRConfig } from "swr";
import { Link, useLocation } from "wouter";
import { ApiError, api, NO_DATA } from "../api/client.ts";
import type { ShownUpload, Upload, UploadDetail } from "../api/types.ts";
import { can, canAddData, NEEDS_TEAM } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { APP_NAME } from "../brand/name.ts";
import { FilesTabs } from "../files/FilesTabs.tsx";
import { Card } from "../layers/shared.tsx";
import { BulkAction, runBulk } from "../ui/bulk.tsx";
import {
  Alert,
  Button,
  ButtonAnchor,
  ButtonLink,
  ConfirmDialog,
  DataTable,
  EmptyState,
  PageHeader,
  Spinner,
  type TableColumn,
  type TableFilter,
  Tooltip,
  useTableView,
} from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { formatBytes } from "../uploads/uploadFile.ts";
import { UploadDeleteError, UploadDeleteFailures } from "../uploads/uploadInUse.tsx";
import { JobsTable } from "./JobsPage.tsx";
import {
  isJobActive,
  isUploadActive,
  POLL_MS,
  Time,
  UPLOAD_STATUS_OPTIONS,
  UploadStatusBadge,
  uploadsRefreshInterval,
  usePolledSWR,
} from "./shared.tsx";

const downloadHref = (upload: Upload) => `/api/uploads/${encodeURIComponent(upload.id)}/download`;

/** Why the upload can't be deleted now (D-156), or null; the server checks again. */
function deleteBlock({ status, inUse }: ShownUpload): string | null {
  if (status === "pending")
    return "The file is still being uploaded. Abort it in the uploads list first.";
  if (inUse === "layer") return "A layer uses this file.";
  if (inUse === "job") return "A job is still using this file.";
  return null;
}

type RowAction = { kind: "abort" | "delete"; upload: ShownUpload };

/** The end of a row: Download, and Delete, or Abort while the file is being sent. */
function UploadActions({
  upload,
  onAsk,
}: {
  upload: ShownUpload;
  onAsk: (action: RowAction) => void;
}) {
  const reasonId = useId();
  const block = deleteBlock(upload);
  return (
    <div className="flex items-center justify-end gap-1">
      {upload.canDownload && (
        <a
          href={downloadHref(upload)}
          className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-sm font-medium text-link-strong hover:bg-primary-50"
          aria-label={`Download ${upload.filename}`}
        >
          <LuDownload className="size-4" aria-hidden />
          Download
        </a>
      )}
      {upload.status === "pending" ? (
        <Button
          variant="ghost"
          className="px-2 py-1"
          aria-label={`Abort ${upload.filename}`}
          onClick={() => onAsk({ kind: "abort", upload })}
        >
          <LuCircleStop className="size-4" aria-hidden />
          Abort
        </Button>
      ) : (
        <Tooltip label={block ?? "Delete"}>
          <Button
            variant="ghost"
            aria-label={`Delete ${upload.filename}`}
            aria-describedby={block ? reasonId : undefined}
            disabled={block !== null}
            focusableWhenDisabled
            className="p-1.5 data-disabled:cursor-not-allowed data-disabled:text-neutral-400"
            onClick={() => onAsk({ kind: "delete", upload })}
          >
            <LuTrash2 className="size-4" aria-hidden />
          </Button>
        </Tooltip>
      )}
      {block && (
        <span id={reasonId} className="sr-only">
          {block}
        </span>
      )}
    </div>
  );
}

const COLUMNS: TableColumn<ShownUpload>[] = [
  {
    id: "filename",
    header: "File",
    accessorFn: (upload) => upload.filename,
    enableSorting: true,
    enableHiding: false,
    cell: ({ row }) => (
      <Link
        href={`/files/uploads/${row.original.id}`}
        className="font-medium text-link hover:underline"
      >
        {row.original.filename}
      </Link>
    ),
  },
  {
    id: "size",
    header: "Size",
    accessorFn: (upload) => upload.size,
    enableSorting: true,
    sortDescFirst: true,
    meta: { className: "whitespace-nowrap text-neutral-700" },
    cell: ({ row }) => formatBytes(row.original.size),
  },
  {
    id: "status",
    header: "Status",
    accessorFn: (upload) => upload.status,
    enableSorting: true,
    cell: ({ row }) => <UploadStatusBadge status={row.original.status} />,
  },
  {
    id: "team",
    header: "Team",
    meta: { className: "text-neutral-700" },
    cell: ({ row }) => row.original.team?.name ?? "—",
  },
  {
    id: "created",
    header: "Uploaded",
    accessorFn: (upload) => upload.createdAt,
    enableSorting: true,
    sortDescFirst: true,
    meta: { className: "whitespace-nowrap text-neutral-600" },
    cell: ({ row }) => <Time iso={row.original.createdAt} />,
  },
];

const FILTERS: TableFilter<ShownUpload>[] = [
  { id: "status", label: "Status", options: UPLOAD_STATUS_OPTIONS },
];

const uploadCount = (count: number) => (count === 1 ? "1 upload" : `${count} uploads`);

/**
 * The uploads bulk bar (D-145). An upload still being sent (pending) can be
 * aborted, which frees its storage; any other upload no layer or job uses can
 * be deleted (D-156). The server refuses the rest, and the toast says why.
 */
function UploadsBulkActions({ selected, clear }: { selected: Upload[]; clear: () => void }) {
  const { mutate } = useSWRConfig();
  const refresh = () => mutate((key) => typeof key === "string" && key.startsWith("/api/uploads"));
  const pending = selected.filter((upload) => upload.status === "pending");
  const sent = selected.filter((upload) => upload.status !== "pending");
  return (
    <>
      <BulkAction
        label={`Abort ${pending.length || ""}`.trim()}
        tone="danger"
        disabled={pending.length === 0}
        confirm={{
          title: `Abort ${uploadCount(pending.length)}?`,
          body:
            pending.length < selected.length
              ? `Only uploads still being sent can be aborted; the other ${selected.length - pending.length} selected are left as they are.`
              : "What was sent so far is discarded.",
          confirmLabel: "Abort uploads",
        }}
        run={() =>
          runBulk(
            pending,
            (upload) => api(`/api/uploads/${upload.id}/abort`, { method: "POST" }),
            { past: "Aborted", verb: "abort", noun: ["upload", "uploads"] },
            refresh,
          )
        }
        onDone={clear}
      />
      <BulkAction
        label={`Delete ${sent.length || ""}`.trim()}
        tone="danger"
        disabled={sent.length === 0}
        confirm={{
          title: `Delete ${uploadCount(sent.length)}?`,
          body: (
            <>
              <p>The stored files and their records are deleted. This cannot be undone.</p>
              <p className="mt-3">
                Files that a layer or a running job still uses are kept. No layer is deleted.
                {pending.length > 0 &&
                  " Uploads still being sent are left as they are: abort them first."}
              </p>
            </>
          ),
          confirmLabel: "Delete uploads",
        }}
        run={() =>
          runBulk(
            sent,
            (upload) => api<void>(`/api/uploads/${upload.id}`, { method: "DELETE" }),
            { past: "Deleted", verb: "delete", noun: ["upload", "uploads"] },
            refresh,
            (failures) => <UploadDeleteFailures failures={failures} />,
          )
        }
        onDone={clear}
      />
    </>
  );
}

/**
 * Files › Uploads: files sent to Karta, newest first, paged on the server (D-141,
 * D-143). Admins get every upload, publishers those of their teams (D-169).
 */
export function UploadsPage() {
  const user = useCurrentUser();
  const admin = can(user, "administer");
  const uploadButton = canAddData(user) ? (
    <ButtonLink href="/layers/new?source=upload" variant="primary">
      <LuUpload className="size-4" aria-hidden />
      Upload a file
    </ButtonLink>
  ) : undefined;
  const table = useTableView({ sort: "-created", filters: ["status"] });
  const [asked, setAsked] = useState<RowAction | null>(null);
  const columns = useMemo<TableColumn<ShownUpload>[]>(
    () => [
      ...COLUMNS,
      {
        id: "actions",
        header: () => <span className="sr-only">Actions</span>,
        enableHiding: false,
        cell: ({ row }) => <UploadActions upload={row.original} onAsk={setAsked} />,
      },
    ],
    [],
  );
  const { data, error } = usePolledSWR<{ uploads: ShownUpload[]; total?: number }>(
    `/api/uploads?${table.query()}`,
    uploadsRefreshInterval,
    { keepPreviousData: true },
  );

  return (
    <div>
      <PageHeader
        title="Files"
        description={`Files ${admin ? "" : "your teams "}uploaded to ${APP_NAME}. Each is loaded into a table and becomes one or more layers.`}
        actions={uploadButton}
      />
      <FilesTabs current="uploads" />
      {error && !data ? (
        <Alert title="The uploads could not be loaded">{error.message}</Alert>
      ) : (
        <DataTable
          id="uploads"
          label="Uploads"
          mode="server"
          table={table}
          columns={columns}
          rows={data?.uploads}
          total={data?.total}
          getRowId={(upload) => upload.id}
          rowLabel={(upload) => upload.filename}
          filters={FILTERS}
          selectable
          bulkActions={(selected, clear) => (
            <UploadsBulkActions selected={selected} clear={clear} />
          )}
          searchPlaceholder="Search file names"
          skeletonColumns={5}
          empty={
            <EmptyState title="No uploads yet" action={uploadButton}>
              {uploadButton
                ? "Upload map data, a table with coordinates, or an aerial or satellite image."
                : NEEDS_TEAM}
            </EmptyState>
          }
        />
      )}
      {asked?.kind === "delete" && (
        <DeleteUploadDialog
          key={asked.upload.id}
          upload={asked.upload}
          onClose={() => setAsked(null)}
        />
      )}
      {asked?.kind === "abort" && (
        <AbortUploadDialog
          key={asked.upload.id}
          upload={asked.upload}
          onClose={() => setAsked(null)}
        />
      )}
    </div>
  );
}

function AbortUploadDialog({ upload, onClose }: { upload: Upload; onClose: () => void }) {
  const { mutate } = useSWRConfig();
  const [busy, setBusy] = useState(false);

  async function abort() {
    setBusy(true);
    try {
      await api(`/api/uploads/${encodeURIComponent(upload.id)}/abort`, { method: "POST" });
      toast.success(`The upload of ${upload.filename} was aborted.`);
    } catch (caught) {
      toast.error(
        caught instanceof ApiError ? caught.message : "Something went wrong. Try again.",
        "The upload could not be aborted",
      );
    }
    onClose();
    void mutate((key) => typeof key === "string" && key.startsWith("/api/uploads"));
  }

  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={`Abort “${upload.filename}”?`}
      confirmLabel="Abort upload"
      tone="danger"
      busy={busy}
      onConfirm={() => void abort()}
    >
      <p>What was sent so far is discarded.</p>
    </ConfirmDialog>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-3 gap-3 py-2">
      <dt className="text-neutral-500">{label}</dt>
      <dd className="col-span-2 text-neutral-900">{children}</dd>
    </div>
  );
}

const detailRefreshInterval = (data: UploadDetail | undefined) =>
  data && (isUploadActive(data.upload) || data.jobs.some(isJobActive)) ? POLL_MS : 0;

/** Asks, then deletes the stored file and its record; `onDeleted` once that is done. */
function DeleteUploadDialog({
  upload,
  onClose,
  onDeleted,
}: {
  upload: Upload;
  onClose: () => void;
  onDeleted?: () => void;
}) {
  const { mutate } = useSWRConfig();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const key = `/api/uploads/${encodeURIComponent(upload.id)}`;

  async function remove() {
    setBusy(true);
    setError(null);
    try {
      await api<void>(key, { method: "DELETE" });
      toast.success(`${upload.filename} was deleted.`);
      onClose();
      onDeleted?.();
      // Not the upload's own key: it would only answer 404.
      void mutate(
        (item) => typeof item === "string" && item.startsWith("/api/uploads") && item !== key,
      );
    } catch (caught) {
      setError(caught);
      setBusy(false);
      // It may be in use since the page loaded: show what uses it now.
      void mutate((item) => typeof item === "string" && item.startsWith("/api/uploads"));
    }
  }

  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={`Delete “${upload.filename}”?`}
      confirmLabel="Delete upload"
      tone="danger"
      busy={busy}
      onConfirm={() => void remove()}
    >
      <p>
        The stored file ({formatBytes(upload.size)}) and its record are deleted. This cannot be
        undone.
      </p>
      {upload.status !== "aborted" && (
        <p className="mt-3">Its jobs stay in the jobs list, but can no longer be retried.</p>
      )}
      {error !== null && (
        <div className="mt-3">
          <Alert>
            <UploadDeleteError error={error} />
          </Alert>
        </div>
      )}
    </ConfirmDialog>
  );
}

/** Files › Uploads › one upload: the file, its jobs and the layers made from it. */
export function UploadDetailPage({ id }: { id: string }) {
  const [asking, setAsking] = useState(false);
  const [, navigate] = useLocation();
  const canAdminister = can(useCurrentUser(), "administer");
  const { data, error, isLoading } = usePolledSWR<UploadDetail>(
    `/api/uploads/${encodeURIComponent(id)}`,
    detailRefreshInterval,
  );

  if (isLoading) {
    return (
      <div className="flex justify-center py-12">
        <Spinner label="Loading upload" />
      </div>
    );
  }
  if (error?.status === 404) {
    return (
      <EmptyState
        title="Upload not found"
        action={
          <Link href="/files/uploads" className="text-sm text-link hover:underline">
            Back to uploads
          </Link>
        }
      >
        It may have been deleted, or the link is wrong.
      </EmptyState>
    );
  }
  if (!data) {
    return <Alert title="The upload could not be loaded">{error?.message ?? NO_DATA}</Alert>;
  }
  const { upload, jobs, layers } = data;
  const block = deleteBlock(upload);
  return (
    <div>
      <PageHeader
        title={upload.filename}
        breadcrumbs={[
          { label: "Files", href: "/files" },
          { label: "Uploads", href: "/files/uploads" },
          { label: upload.filename },
        ]}
        badges={<UploadStatusBadge status={upload.status} />}
        actions={
          upload.canDownload ? (
            <ButtonAnchor href={downloadHref(upload)}>
              <LuDownload className="size-4" aria-hidden />
              Download
            </ButtonAnchor>
          ) : undefined
        }
        menu={[
          {
            label: "Delete upload",
            danger: true,
            icon: <LuTrash2 className="size-4" aria-hidden />,
            onSelect: () => setAsking(true),
            ...(block && { disabled: true, hint: block }),
          },
        ]}
      />
      {asking && (
        <DeleteUploadDialog
          upload={upload}
          onClose={() => setAsking(false)}
          onDeleted={() => navigate("/files/uploads")}
        />
      )}
      <div className="space-y-6">
        <div className="grid gap-6 lg:grid-cols-2">
          <Card title="File">
            <dl className="divide-y divide-neutral-100 text-sm">
              <Row label="Size">{formatBytes(upload.size)}</Row>
              <Row label="Type">
                <span className="font-mono text-xs">{upload.contentType}</span>
              </Row>
              <Row label="Team">{upload.team?.name ?? "None: only admins see it"}</Row>
              <Row label="Uploaded">
                <Time iso={upload.createdAt} />
              </Row>
              <Row label="Updated">
                <Time iso={upload.updatedAt} />
              </Row>
            </dl>
            {upload.error && (
              <div className="mt-4">
                <Alert title="Error">
                  <p className="break-words whitespace-pre-wrap">{upload.error}</p>
                </Alert>
              </div>
            )}
          </Card>
          <Card title="Layers">
            {layers.length === 0 ? (
              <p className="text-sm text-neutral-500">
                {upload.status === "done"
                  ? canAdminister
                    ? "The layers made from this file have been deleted."
                    : "No layer you can open uses this file."
                  : "Layers appear here once the file has been loaded."}
              </p>
            ) : (
              <ul className="space-y-1 text-sm">
                {layers.map((layer) => (
                  <li key={layer.id}>
                    <Link href={`/layers/${layer.id}`} className="text-link hover:underline">
                      {layer.title}
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
        <section aria-labelledby="upload-jobs">
          <h2 id="upload-jobs" className="mb-3 text-base font-semibold text-neutral-900">
            Jobs
          </h2>
          {jobs.length === 0 ? (
            <p className="text-sm text-neutral-500">No jobs for this upload yet.</p>
          ) : (
            <JobsTable jobs={jobs} caption="Jobs for this upload" />
          )}
        </section>
      </div>
    </div>
  );
}
