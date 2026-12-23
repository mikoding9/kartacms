import { useState } from "react";
import { LuTrash2, LuUpload } from "react-icons/lu";
import { useSWRConfig } from "swr";
import { Link, useLocation } from "wouter";
import { api } from "../api/client.ts";
import type { Upload, UploadDetail } from "../api/types.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { APP_NAME } from "../brand/name.ts";
import { FilesTabs } from "../files/FilesTabs.tsx";
import { Card } from "../layers/shared.tsx";
import { BulkAction, runBulk } from "../ui/bulk.tsx";
import {
  Alert,
  ButtonLink,
  ConfirmDialog,
  DataTable,
  EmptyState,
  PageHeader,
  Spinner,
  type TableColumn,
  type TableFilter,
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

const COLUMNS: TableColumn<Upload>[] = [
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

const FILTERS: TableFilter<Upload>[] = [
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
  const canUpload = admin || user.teams.length > 0;
  const table = useTableView({ sort: "-created", filters: ["status"] });
  const { data, error } = usePolledSWR<{ uploads: Upload[]; total?: number }>(
    `/api/uploads?${table.query()}`,
    uploadsRefreshInterval,
    { keepPreviousData: true },
  );

  return (
    <div>
      <PageHeader
        title="Files"
        description={`Files ${admin ? "" : "your teams "}uploaded to ${APP_NAME}. Each is loaded into a table and becomes one or more layers.`}
        actions={
          canUpload ? (
            <ButtonLink href="/layers/new?source=upload" variant="primary">
              <LuUpload className="size-4" aria-hidden />
              Upload a file
            </ButtonLink>
          ) : undefined
        }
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
          columns={COLUMNS}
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
            <EmptyState title="No uploads yet">
              Upload a vector file or a raster from Add layer.
            </EmptyState>
          }
        />
      )}
    </div>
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

/** Why the upload can't be deleted now (D-156), for its menu item; the server checks again. */
function deleteBlocked({ upload, jobs, layers }: UploadDetail): {
  disabled?: boolean;
  hint?: string;
} {
  if (upload.status === "pending") {
    return {
      disabled: true,
      hint: "The file is still being uploaded. Abort it in the uploads list first.",
    };
  }
  if (layers.length > 0) {
    return {
      disabled: true,
      hint: `${layers.length === 1 ? "A layer uses" : `${layers.length} layers use`} this file. See Layers on this page.`,
    };
  }
  if (jobs.some((job) => isJobActive(job) && job.type !== "drop_uploaded_table")) {
    return { disabled: true, hint: "A job is still using this file." };
  }
  return {};
}

function DeleteUploadDialog({
  upload,
  hasJobs,
  open,
  onOpenChange,
}: {
  upload: Upload;
  hasJobs: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [, navigate] = useLocation();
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
      navigate("/files/uploads");
      // Not this page's own key: it would only answer 404.
      void mutate(
        (item) => typeof item === "string" && item.startsWith("/api/uploads") && item !== key,
      );
    } catch (caught) {
      setError(caught);
      setBusy(false);
      // It may be in use since the page loaded: show the layers and jobs as they are now.
      void mutate(key);
    }
  }

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        if (busy) return;
        setError(null);
        onOpenChange(next);
      }}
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
      {hasJobs && (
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
    return (
      <Alert title="The upload could not be loaded">{error?.message ?? "No data received."}</Alert>
    );
  }
  const { upload, jobs, layers } = data;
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
        menu={[
          {
            label: "Delete upload",
            danger: true,
            icon: <LuTrash2 className="size-4" aria-hidden />,
            onSelect: () => setAsking(true),
            ...deleteBlocked(data),
          },
        ]}
      />
      <DeleteUploadDialog
        upload={upload}
        hasJobs={jobs.length > 0}
        open={asking}
        onOpenChange={setAsking}
      />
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
