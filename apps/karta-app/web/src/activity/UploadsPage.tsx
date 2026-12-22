import type { ColumnDef } from "@tanstack/react-table";
import { Link } from "wouter";
import type { Upload, UploadDetail } from "../api/types.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { APP_NAME } from "../brand/name.ts";
import { FilesTabs } from "../files/FilesTabs.tsx";
import { Card } from "../layers/shared.tsx";
import {
  Alert,
  DataTable,
  EmptyState,
  PageHeader,
  Spinner,
  type TableFilter,
  useTableView,
} from "../ui/index.tsx";
import { formatBytes } from "../uploads/uploadFile.ts";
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

const COLUMNS: ColumnDef<Upload>[] = [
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

/** Files › Uploads: files sent to Karta, newest first, paged on the server (D-141, D-143). */
export function UploadsPage() {
  const isAdmin = useCurrentUser()?.isAdmin === true;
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
        description={`Files uploaded to ${APP_NAME}. Each is loaded into a table and becomes one or more layers.`}
        actions={
          isAdmin ? (
            <Link href="/layers/new?source=upload" className="text-sm text-link hover:underline">
              Upload a file
            </Link>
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
          filters={FILTERS}
          searchPlaceholder="Search file names"
          skeletonColumns={4}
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

/** Files › Uploads › one upload: the file, its jobs and the layers made from it. */
export function UploadDetailPage({ id }: { id: string }) {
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
        The link may be wrong.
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
      <div className="mb-1 text-sm">
        <Link href="/files/uploads" className="text-link hover:underline">
          Uploads
        </Link>
      </div>
      <PageHeader
        title={upload.filename}
        description={<UploadStatusBadge status={upload.status} />}
      />
      <div className="space-y-6">
        <div className="grid gap-6 lg:grid-cols-2">
          <Card title="File">
            <dl className="divide-y divide-neutral-100 text-sm">
              <Row label="Size">{formatBytes(upload.size)}</Row>
              <Row label="Type">
                <span className="font-mono text-xs">{upload.contentType}</span>
              </Row>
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
                  ? "The layers made from this file have been deleted."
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
