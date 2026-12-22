import { Link } from "wouter";
import type { Upload, UploadDetail } from "../api/types.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { APP_NAME } from "../brand/name.ts";
import { FilesTabs } from "../files/FilesTabs.tsx";
import { Card } from "../layers/shared.tsx";
import { Alert, EmptyState, PageHeader, Spinner } from "../ui/index.tsx";
import { formatBytes } from "../uploads/uploadFile.ts";
import { JobsTable } from "./JobsPage.tsx";
import {
  isJobActive,
  isUploadActive,
  POLL_MS,
  Time,
  UploadStatusBadge,
  uploadsRefreshInterval,
  usePolledSWR,
} from "./shared.tsx";

const TH = "px-4 py-2.5";

/** Files › Uploads: files sent to Karta, newest first (D-141). */
export function UploadsPage() {
  const isAdmin = useCurrentUser()?.isAdmin === true;
  const { data, error, isLoading } = usePolledSWR<{ uploads: Upload[] }>(
    "/api/uploads",
    uploadsRefreshInterval,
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
      {isLoading ? (
        <div className="flex justify-center py-12">
          <Spinner label="Loading uploads" />
        </div>
      ) : error && !data ? (
        <Alert title="The uploads could not be loaded">{error.message}</Alert>
      ) : !data || data.uploads.length === 0 ? (
        <EmptyState title="No uploads yet">
          Upload a vector file or a raster from Add layer.
        </EmptyState>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-neutral-200 bg-surface">
          <table className="w-full text-left text-sm">
            <caption className="sr-only">Uploads</caption>
            <thead className="border-b border-neutral-200 bg-neutral-50 text-xs font-medium tracking-wide text-neutral-600 uppercase">
              <tr>
                <th scope="col" className={TH}>
                  File
                </th>
                <th scope="col" className={TH}>
                  Size
                </th>
                <th scope="col" className={TH}>
                  Status
                </th>
                <th scope="col" className={TH}>
                  Uploaded
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100">
              {data.uploads.map((upload) => (
                <tr key={upload.id} className="hover:bg-neutral-50">
                  <td className="px-4 py-2.5">
                    <Link
                      href={`/files/uploads/${upload.id}`}
                      className="font-medium text-link hover:underline"
                    >
                      {upload.filename}
                    </Link>
                  </td>
                  <td className="px-4 py-2.5 whitespace-nowrap text-neutral-700">
                    {formatBytes(upload.size)}
                  </td>
                  <td className="px-4 py-2.5">
                    <UploadStatusBadge status={upload.status} />
                  </td>
                  <td className="px-4 py-2.5 whitespace-nowrap text-neutral-600">
                    <Time iso={upload.createdAt} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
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
