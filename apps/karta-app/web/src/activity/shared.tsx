/** Labels, badges and polling rules shared by the Activity screens (jobs and uploads). */
import { useEffect, useState } from "react";
import useSWR, { type SWRResponse } from "swr";
import type { ApiError } from "../api/client.ts";
import type { Job, JobStatus, Upload, UploadStatus } from "../api/types.ts";
import { Badge, ProgressBar } from "../ui/index.tsx";

const JOB_TYPE_LABEL: Record<string, string> = {
  vector_ingest: "Vector ingest",
  drop_uploaded_table: "Delete uploaded data",
  noop: "No-op",
  sprite_build: "Sprite build",
  glyph_build: "Font build",
  tile_cache_purge: "Tile-cache purge",
};

export function jobTypeLabel(type: string): string {
  return JOB_TYPE_LABEL[type] ?? type;
}

const JOB_STATUS: Record<
  JobStatus,
  { label: string; tone: "gray" | "blue" | "green" | "red" | "amber" }
> = {
  queued: { label: "Queued", tone: "gray" },
  running: { label: "Running", tone: "blue" },
  succeeded: { label: "Succeeded", tone: "green" },
  failed: { label: "Failed", tone: "red" },
  cancelled: { label: "Cancelled", tone: "amber" },
};

export function JobStatusBadge({ status }: { status: JobStatus }) {
  const known = JOB_STATUS[status] ?? { label: status, tone: "gray" as const };
  return <Badge tone={known.tone}>{known.label}</Badge>;
}

const UPLOAD_STATUS: Record<
  UploadStatus,
  { label: string; tone: "gray" | "blue" | "green" | "red" | "amber" }
> = {
  pending: { label: "Uploading", tone: "gray" },
  uploaded: { label: "Uploaded", tone: "blue" },
  processing: { label: "Processing", tone: "blue" },
  done: { label: "Loaded", tone: "green" },
  failed: { label: "Failed", tone: "red" },
  aborted: { label: "Aborted", tone: "amber" },
};

export function UploadStatusBadge({ status }: { status: UploadStatus }) {
  const known = UPLOAD_STATUS[status] ?? { label: status, tone: "gray" as const };
  return <Badge tone={known.tone}>{known.label}</Badge>;
}

export const isJobActive = (job: Pick<Job, "status">) =>
  job.status === "queued" || job.status === "running";

/** Poll every 2 s while something is still moving, and not at all once nothing is (D-061). */
export const POLL_MS = 2000;

export function jobsRefreshInterval(data: { jobs: Job[] } | undefined): number {
  return data?.jobs.some(isJobActive) ? POLL_MS : 0;
}

export function jobRefreshInterval(data: { job: Job } | undefined): number {
  return data && isJobActive(data.job) ? POLL_MS : 0;
}

/** An upload is moving while its ingest may still change it. */
export const isUploadActive = (upload: Pick<Upload, "status">) =>
  upload.status === "uploaded" || upload.status === "processing";

export function uploadsRefreshInterval(data: { uploads: Upload[] } | undefined): number {
  return data?.uploads.some(isUploadActive) ? POLL_MS : 0;
}

/**
 * useSWR that polls at `intervalFor(data)` ms, 0 meaning not at all. SWR only reads a
 * function-valued refreshInterval when it schedules the next poll, so a list that loads
 * with nothing running would never start polling after a retry; here the interval follows
 * the data, whether it came from a fetch or a local mutate.
 */
export function usePolledSWR<T>(
  key: string | null,
  intervalFor: (data: T | undefined) => number,
): SWRResponse<T, ApiError> {
  const [pollMs, setPollMs] = useState(0);
  const result = useSWR<T, ApiError>(key, { refreshInterval: pollMs });
  const wanted = intervalFor(result.data);
  useEffect(() => setPollMs(wanted), [wanted]);
  return result;
}

export function JobProgress({ job }: { job: Pick<Job, "status" | "progress"> }) {
  if (job.status !== "running") return null;
  return <ProgressBar value={job.progress} label="Job progress" className="w-32" />;
}

export function formatDateTime(iso: string | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** The first line of an error, cut to about `length` characters. */
export function excerpt(text: string | null, length = 80): string {
  if (!text) return "";
  const line = text.split("\n")[0]?.trim() ?? "";
  return line.length > length ? `${line.slice(0, length - 1).trimEnd()}…` : line;
}

export function Time({ iso }: { iso: string | null }) {
  if (!iso) return <span>—</span>;
  return <time dateTime={iso}>{formatDateTime(iso)}</time>;
}

/** A tile-cache purge's result: "Deleted 1 tile", "Deleted 1,234 tiles". */
export function deletedText(deleted: number): string {
  return `Deleted ${deleted.toLocaleString()} ${deleted === 1 ? "tile" : "tiles"}`;
}
