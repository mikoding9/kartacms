/**
 * My exports (/exports, every signed-in user, D-100): the caller's exports with
 * status and progress, polled while any is unfinished. Admins can show
 * everyone's. Download is a plain link to the API, which checks the caller and
 * redirects to a signed URL that names the file.
 */
import { useId, useState } from "react";
import { LuCircleStop, LuDownload, LuTrash2 } from "react-icons/lu";
import { useSWRConfig } from "swr";
import { Link } from "wouter";
import { excerpt, JobStatusBadge, Time, usePolledSWR } from "../activity/shared.tsx";
import { ApiError, api } from "../api/client.ts";
import type { ExportJson } from "../api/types.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import {
  Alert,
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  PageHeader,
  ProgressBar,
  Spinner,
} from "../ui/index.tsx";
import { formatBytes } from "../uploads/uploadFile.ts";
import {
  crsLabel,
  exportsKey,
  exportsRefreshInterval,
  formatLabel,
  isExportActive,
} from "./formats.ts";

const TH = "px-3 py-2.5";
const TD = "px-3 py-2.5";

const toMessage = (error: unknown) =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

export function MyExportsPage() {
  const isAdmin = useCurrentUser()?.isAdmin === true;
  const [everyone, setEveryone] = useState(false);
  const checkboxId = useId();
  const all = isAdmin && everyone;
  const key = exportsKey(all);
  const { data, error, isLoading } = usePolledSWR<{ exports: ExportJson[] }>(
    key,
    exportsRefreshInterval,
  );
  const { mutate } = useSWRConfig();
  const [notice, setNotice] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<ExportJson | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  async function cancel(item: ExportJson) {
    setBusy(item.id);
    setNotice(null);
    try {
      await api<unknown>(`/api/exports/${encodeURIComponent(item.id)}/cancel`, { method: "POST" });
      await mutate(key);
    } catch (caught) {
      setNotice(toMessage(caught));
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    if (!deleting) return;
    setBusy(deleting.id);
    setNotice(null);
    try {
      await api<void>(`/api/exports/${encodeURIComponent(deleting.id)}`, { method: "DELETE" });
      await mutate(
        key,
        (current: { exports: ExportJson[] } | undefined) =>
          current
            ? { exports: current.exports.filter((item) => item.id !== deleting.id) }
            : current,
        { revalidate: true },
      );
      setDeleting(null);
    } catch (caught) {
      setNotice(toMessage(caught));
      setDeleting(null);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div>
      <PageHeader
        title="My exports"
        description="Files exported from layers. Each is kept for a while, then deleted. The list updates while exports run."
      />
      {isAdmin && (
        <div className="mb-4 flex items-center gap-2">
          <input
            id={checkboxId}
            type="checkbox"
            checked={everyone}
            onChange={(event) => setEveryone(event.target.checked)}
            className="size-4 accent-primary-600"
          />
          <label htmlFor={checkboxId} className="text-sm text-neutral-800">
            Everyone
          </label>
        </div>
      )}
      {notice && (
        <div className="mb-4">
          <Alert>{notice}</Alert>
        </div>
      )}
      {isLoading && !data ? (
        <div className="flex justify-center py-12">
          <Spinner label="Loading exports" />
        </div>
      ) : error && !data ? (
        <Alert title="The exports could not be loaded">{error.message}</Alert>
      ) : !data || data.exports.length === 0 ? (
        <EmptyState title="No exports yet">
          Open a layer and choose Export to make a file of its data.
        </EmptyState>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-neutral-200 bg-surface">
          <table className="w-full text-left text-sm">
            <caption className="sr-only">Exports</caption>
            <thead className="border-b border-neutral-200 bg-neutral-50 text-xs font-medium tracking-wide text-neutral-600 uppercase">
              <tr>
                <th scope="col" className={TH}>
                  Layer
                </th>
                {all && (
                  <th scope="col" className={TH}>
                    Requested by
                  </th>
                )}
                <th scope="col" className={TH}>
                  Format
                </th>
                <th scope="col" className={TH}>
                  Filters
                </th>
                <th scope="col" className={TH}>
                  Status
                </th>
                <th scope="col" className={TH}>
                  Size
                </th>
                <th scope="col" className={TH}>
                  Features
                </th>
                <th scope="col" className={TH}>
                  Created
                </th>
                <th scope="col" className={TH}>
                  Expires
                </th>
                <th scope="col" className={TH}>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100">
              {data.exports.map((item) => (
                <tr key={item.id} aria-label={item.filename} className="align-top">
                  <td className={TD}>
                    {item.layer ? (
                      <Link
                        href={`/layers/${item.layer.id}`}
                        className="font-medium text-link hover:underline"
                      >
                        {item.layer.title}
                      </Link>
                    ) : (
                      <span className="text-neutral-500">Deleted layer</span>
                    )}
                    {item.stale && (
                      <div className="mt-1">
                        <span title="The layer's data changed after this export was made.">
                          <Badge tone="amber">Data changed since</Badge>
                        </span>
                      </div>
                    )}
                  </td>
                  {all && <td className={TD}>{item.requestedBy?.name ?? "—"}</td>}
                  <td className={`${TD} whitespace-nowrap`}>
                    {formatLabel(item.format)}
                    <div className="text-xs text-neutral-500">{crsLabel(item.crs)}</div>
                  </td>
                  <td className={`${TD} max-w-xs text-neutral-700`}>
                    {item.filtersText ?? <span className="text-neutral-500">All rows</span>}
                    {item.attributes && (
                      <div className="text-xs text-neutral-500">
                        {item.attributes.length}{" "}
                        {item.attributes.length === 1 ? "attribute" : "attributes"}
                      </div>
                    )}
                  </td>
                  <td className={TD}>
                    <div className="flex flex-col gap-1">
                      <JobStatusBadge status={item.status} />
                      {item.status === "running" && (
                        <ProgressBar
                          value={item.progress}
                          label="Export progress"
                          className="w-28"
                        />
                      )}
                      {item.error && (
                        <span className="text-xs text-red-700" title={item.error}>
                          {excerpt(item.error, 60)}
                        </span>
                      )}
                    </div>
                  </td>
                  <td className={`${TD} whitespace-nowrap`}>
                    {item.sizeBytes === null ? "—" : formatBytes(item.sizeBytes)}
                  </td>
                  <td className={`${TD} whitespace-nowrap`}>
                    {item.featureCount === null ? "—" : item.featureCount.toLocaleString()}
                  </td>
                  <td className={`${TD} whitespace-nowrap text-neutral-600`}>
                    <Time iso={item.createdAt} />
                  </td>
                  <td className={`${TD} whitespace-nowrap text-neutral-600`}>
                    <Time iso={item.expiresAt} />
                  </td>
                  <td className={TD}>
                    <div className="flex justify-end gap-1">
                      {item.downloadable && (
                        <a
                          href={`/api/exports/${encodeURIComponent(item.id)}/download`}
                          className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-sm font-medium text-link-strong hover:bg-primary-50"
                          aria-label={`Download ${item.filename}`}
                        >
                          <LuDownload className="size-4" aria-hidden />
                          Download
                        </a>
                      )}
                      {isExportActive(item) && (
                        <Button
                          variant="ghost"
                          className="px-2 py-1"
                          busy={busy === item.id}
                          aria-label={`Cancel ${item.filename}`}
                          onClick={() => void cancel(item)}
                        >
                          <LuCircleStop className="size-4" aria-hidden />
                          Cancel
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        className="px-2 py-1"
                        aria-label={`Delete ${item.filename}`}
                        onClick={() => setDeleting(item)}
                      >
                        <LuTrash2 className="size-4" aria-hidden />
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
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
