/** Labels, badges and polling rules shared by the Jobs and Uploads screens. */
import { useEffect, useRef, useState } from "react";
import useSWR, { type SWRResponse } from "swr";
import type { ApiError } from "../api/client.ts";
import type { Job, JobStatus, Upload, UploadStatus } from "../api/types.ts";
import { type JobEvent, useEventStreamConnected, useJobEvents } from "../notifications/events.ts";
import { isPhotoImport } from "../photoImport/notices.ts";
import { Badge, ProgressBar } from "../ui/index.tsx";
import { formatBytes } from "../uploads/uploadFile.ts";

/** Each job type in plain words (D-198): its name, and how it is told when it ended. */
const JOB_TYPE: Record<string, { label: string; done: string; failed: string }> = {
  vector_ingest: { label: "Load data", done: "Data loaded", failed: "Loading data failed" },
  drop_uploaded_table: {
    label: "Delete uploaded data",
    done: "Uploaded data deleted",
    failed: "Deleting uploaded data failed",
  },
  noop: { label: "Test job", done: "Test job finished", failed: "Test job failed" },
  sprite_build: {
    label: "Build icon set",
    done: "Icon set built",
    failed: "Building the icon set failed",
  },
  glyph_build: { label: "Build font", done: "Font built", failed: "Building the font failed" },
  tile_cache_purge: {
    label: "Clear cached tiles",
    done: "Cached tiles cleared",
    failed: "Clearing cached tiles failed",
  },
  vector_tile_build: {
    label: "Build map tiles",
    done: "Map tiles built",
    failed: "Building map tiles failed",
  },
  cleanup: {
    label: "Clean up files",
    done: "Files cleaned up",
    failed: "Cleaning up files failed",
  },
  export: { label: "Export", done: "Export finished", failed: "Export failed" },
  raster_build: {
    label: "Prepare image",
    done: "Image prepared",
    failed: "Preparing the image failed",
  },
  layer_fields: {
    label: "Change fields",
    done: "Fields changed",
    failed: "Changing the fields failed",
  },
  layer_create: {
    label: "Create layer",
    done: "Layer created",
    failed: "Creating the layer failed",
  },
  recipe_run: {
    label: "Make layer from other layers",
    done: "Layer made from other layers",
    failed: "Making a layer from other layers failed",
  },
  attachment_process: {
    label: "Process photo or PDF",
    done: "Photo or PDF processed",
    failed: "Processing a photo or PDF failed",
  },
  attachment_import_read: {
    label: "Check photo import",
    done: "Photo import checked",
    failed: "Checking the photo import failed",
  },
  attachment_import: {
    label: "Import photos",
    done: "Photos imported",
    failed: "Importing photos failed",
  },
};

export function jobTypeLabel(type: string): string {
  return JOB_TYPE[type]?.label ?? type;
}

/** What to tell of a job that ended: "Data loaded", "Loading data failed". */
export function jobOutcome(type: string, failed: boolean): string {
  const known = JOB_TYPE[type];
  if (!known) return `${type} ${failed ? "failed" : "finished"}`;
  return failed ? known.failed : known.done;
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

/** The job statuses as filter options (D-143). */
export const JOB_STATUS_OPTIONS = Object.entries(JOB_STATUS).map(([value, { label }]) => ({
  value,
  label,
}));

/** The job types as filter options, by label. */
export const JOB_TYPE_OPTIONS = Object.entries(JOB_TYPE)
  .map(([value, { label }]) => ({ value, label }))
  .sort((a, b) => a.label.localeCompare(b.label));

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

/** The upload statuses as filter options (D-143). */
export const UPLOAD_STATUS_OPTIONS = Object.entries(UPLOAD_STATUS).map(([value, { label }]) => ({
  value,
  label,
}));

export function UploadStatusBadge({ status }: { status: UploadStatus }) {
  const known = UPLOAD_STATUS[status] ?? { label: status, tone: "gray" as const };
  return <Badge tone={known.tone}>{known.label}</Badge>;
}

export const isJobActive = (job: Pick<Job, "status">) =>
  job.status === "queued" || job.status === "running";

/**
 * A photo import that ended isn't taken up again: its zip is gone, and is sent again (D-190).
 * A layer that couldn't be made again is run from its own page, by its present recipe (D-253).
 */
export const canRetryJob = (job: Pick<Job, "status" | "type" | "layerId">) =>
  (job.status === "failed" || job.status === "cancelled") &&
  !isPhotoImport(job.type) &&
  !(job.type === "recipe_run" && job.layerId !== null);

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
 *
 * Job events (D-145) refetch the key as soon as a job is created or changes, so lists
 * and progress bars move live; while the stream is open the poll slows to 30 s.
 */
export function usePolledSWR<T>(
  key: string | null,
  intervalFor: (data: T | undefined) => number,
  {
    keepPreviousData = false,
    matchEvent,
  }: {
    /** Keep showing the last answer while a new key loads (a table's next page). */
    keepPreviousData?: boolean;
    /** Which job events refetch this key; every one by default. */
    matchEvent?: ((event: JobEvent) => boolean) | undefined;
  } = {},
): SWRResponse<T, ApiError> {
  const [pollMs, setPollMs] = useState(0);
  const result = useSWR<T, ApiError>(key, { refreshInterval: pollMs, keepPreviousData });
  const connected = useEventStreamConnected();
  const wanted = intervalFor(result.data);
  // With the job event stream open (D-145), events drive the refetches; the poll stays as a slow safety net.
  const effective = wanted > 0 && connected ? Math.max(wanted, STREAM_POLL_MS) : wanted;
  useEffect(() => setPollMs(effective), [effective]);

  const mutate = useRef(result.mutate);
  mutate.current = result.mutate;
  // The stream does not replay what it missed: refetch when it (re)connects. Not when it was
  // open already: SWR has just asked for a new key itself.
  const wasConnected = useRef(connected);
  useEffect(() => {
    if (connected && !wasConnected.current && key !== null) void mutate.current();
    wasConnected.current = connected;
  }, [connected, key]);
  const pending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(pending.current), []);
  useJobEvents((event) => {
    if (matchEvent && !matchEvent(event)) return;
    // Progress events can come several a second: refetch at most once per EVENT_REFETCH_MS.
    if (pending.current !== undefined) return;
    pending.current = setTimeout(() => {
      pending.current = undefined;
      void mutate.current();
    }, EVENT_REFETCH_MS);
  }, key !== null);
  return result;
}

/** The poll while the job event stream is open (D-145). */
export const STREAM_POLL_MS = 30_000;
/** How long job events are gathered before one refetch. */
export const EVENT_REFETCH_MS = 500;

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

/** "Dec 30, 10:00": a time in little room, where the year goes without saying. */
export function formatShortDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function Time({ iso }: { iso: string | null }) {
  if (!iso) return <span>—</span>;
  return <time dateTime={iso}>{formatDateTime(iso)}</time>;
}

/** A tile-cache purge's result: "Deleted 1 tile", "Deleted 1,234 tiles". */
export function deletedText(deleted: number): string {
  return `Deleted ${deleted.toLocaleString()} ${deleted === 1 ? "tile" : "tiles"}`;
}

const plural = (n: number, one: string, many: string) =>
  `${n.toLocaleString()} ${n === 1 ? one : many}`;

/**
 * A recipe run's result (D-253): "Made 1,234 features", and the shapes that had to be
 * repaired on the way.
 */
export function recipeResultText(result: Job["result"]): string | null {
  const counts = result?.step_counts;
  const made = Array.isArray(counts) ? counts.at(-1) : undefined;
  if (typeof made !== "number") return null;
  const repaired = result?.repaired;
  return (
    `Made ${plural(made, "feature", "features")}` +
    (typeof repaired === "number" && repaired > 0
      ? `, and repaired ${plural(repaired, "invalid shape", "invalid shapes")}`
      : "")
  );
}

/** A zoom range: "0–14", or "5" when both ends are the same. */
export function zoomRange(min: number, max: number): string {
  return min === max ? String(min) : `${min}–${max}`;
}

/** A vector tile build's result: "Built 1,234 features, 3 MB, zooms 0–14". */
export function buildResultText(result: Job["result"]): string | null {
  if (!result || typeof result.size !== "number") return null;
  const parts = [formatBytes(result.size)];
  if (typeof result.min_zoom === "number" && typeof result.max_zoom === "number") {
    parts.push(`zooms ${zoomRange(result.min_zoom, result.max_zoom)}`);
  }
  if (typeof result.features === "number") {
    return `Built ${plural(result.features, "feature", "features")}, ${parts.join(", ")}`;
  }
  return `Built ${parts.join(", ")}`;
}

/** A CSV ingest's rows left out (D-119): "Skipped 3 rows without coordinates". */
export function skippedText(skipped: number): string {
  return `Skipped ${plural(skipped, "row", "rows")} without coordinates`;
}

/**
 * What to tell about a CSV that was not UTF-8 and had no byte order mark: the worker
 * read it as Windows-1252, which is a guess (`read_as` in the result). Null otherwise.
 */
export function readAsText(readAs: unknown): string | null {
  if (readAs !== "windows-1252") return null;
  return "Read as Windows-1252, because the file is not UTF-8. If letters look wrong, save it as UTF-8 and upload again.";
}

/**
 * A cleanup's result: "Deleted 2 builds and 1 orphaned file (3 MB)", plus
 * the unused thumbnails and icon, sprite and font files (D-157), and
 * ", and dropped 1 replaced table" when a re-ingest's old tables went (D-117).
 */
export function cleanupResultText(result: Job["result"]): string | null {
  if (!result || typeof result.deleted_builds !== "number") return null;
  const orphans = result.deleted_orphans ?? 0;
  const tables = result.dropped_tables ?? 0;
  const thumbnails = result.deleted_thumbnails ?? 0;
  const assets = result.deleted_asset_files ?? 0;
  return (
    `Deleted ${plural(result.deleted_builds, "build", "builds")} and ` +
    `${plural(orphans, "orphaned file", "orphaned files")} (${formatBytes(result.bytes ?? 0)})` +
    (thumbnails > 0 ? `, ${plural(thumbnails, "unused thumbnail", "unused thumbnails")}` : "") +
    (assets > 0
      ? `, ${plural(assets, "unused icon, sprite or font file", "unused icon, sprite or font files")}`
      : "") +
    (tables > 0 ? `, and dropped ${plural(tables, "replaced table", "replaced tables")}` : "")
  );
}
