import { useState } from "react";
import { LuRotateCcw, LuX } from "react-icons/lu";
import useSWR, { useSWRConfig } from "swr";
import { Link } from "wouter";
import { ApiError, api, NO_DATA } from "../api/client.ts";
import type { Job, Layer, UploadDetail } from "../api/types.ts";
import { LargeLayerHint } from "../layers/LargeLayerHint.tsx";
import { Card } from "../layers/shared.tsx";
import { isPhotoImport as isPhotoImportType, refusal } from "../photoImport/notices.ts";
import {
  Alert,
  Button,
  ConfirmDialog,
  EmptyState,
  PageHeader,
  ProgressBar,
  Spinner,
} from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import {
  buildResultText,
  canRetryJob,
  cleanupResultText,
  deletedText,
  isJobActive,
  JobStatusBadge,
  jobRefreshInterval,
  jobTypeLabel,
  readAsText,
  skippedText,
  Time,
  usePolledSWR,
} from "./shared.tsx";

const toMessage = (error: unknown) =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

/** Jobs › one job: status, times, the full error, results, retry and cancel, for whoever may see it (D-169). */
export function JobDetailPage({ id }: { id: string }) {
  const { data, error, isLoading } = usePolledSWR<{ job: Job }>(
    `/api/jobs/${encodeURIComponent(id)}`,
    jobRefreshInterval,
    { matchEvent: (event) => event.id === id },
  );

  if (isLoading) {
    return (
      <div className="flex justify-center py-12">
        <Spinner label="Loading job" />
      </div>
    );
  }
  if (error?.status === 404) {
    return (
      <EmptyState
        title="Job not found"
        action={
          <Link href="/jobs" className="text-sm text-link hover:underline">
            Back to jobs
          </Link>
        }
      >
        The link may be wrong.
      </EmptyState>
    );
  }
  if (!data) {
    return <Alert title="The job could not be loaded">{error?.message ?? NO_DATA}</Alert>;
  }
  return <JobDetail job={data.job} />;
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-3 gap-3 py-2">
      <dt className="text-neutral-500">{label}</dt>
      <dd className="col-span-2 text-neutral-900">{children}</dd>
    </div>
  );
}

function JobDetail({ job }: { job: Job }) {
  const { mutate } = useSWRConfig();
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [busy, setBusy] = useState<"retry" | "cancel" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const canRetry = canRetryJob(job);
  const canCancel = isJobActive(job);

  async function act(action: "retry" | "cancel") {
    setBusy(action);
    setActionError(null);
    try {
      const result = await api<{ job: Job }>(`/api/jobs/${job.id}/${action}`, { method: "POST" });
      await mutate(`/api/jobs/${job.id}`, result, { revalidate: false });
      // The lists show this job too; let them catch up (and start polling again after a retry).
      // Both keys of the list: with and without maintenance jobs.
      await mutate((key) => typeof key === "string" && /^\/api\/jobs(\?|$)/.test(key));
      setConfirmCancel(false);
    } catch (error) {
      // Cancel asks first: its error stays in the dialog, beside the button that failed.
      if (action === "cancel") setActionError(toMessage(error));
      else toast.error(toMessage(error), "The job could not be retried");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div>
      <PageHeader
        title={jobTypeLabel(job.type)}
        breadcrumbs={[{ label: "Jobs", href: "/jobs" }, { label: jobTypeLabel(job.type) }]}
        badges={<JobStatusBadge status={job.status} />}
        description={<span className="font-mono text-xs text-neutral-500">{job.id}</span>}
        actions={
          canRetry || canCancel ? (
            <>
              {canRetry && (
                <Button variant="primary" busy={busy === "retry"} onClick={() => act("retry")}>
                  {busy !== "retry" && <LuRotateCcw className="size-4" aria-hidden />}
                  Retry
                </Button>
              )}
              {canCancel && (
                <Button
                  variant="danger"
                  onClick={() => {
                    setActionError(null);
                    setConfirmCancel(true);
                  }}
                >
                  <LuX className="size-4" aria-hidden />
                  Cancel job
                </Button>
              )}
            </>
          ) : undefined
        }
      />
      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Status">
          <dl className="divide-y divide-neutral-100 text-sm">
            <Row label="Status">
              <JobStatusBadge status={job.status} />
            </Row>
            <Row label="Progress">
              {job.status === "running" ? (
                <ProgressBar value={job.progress} label="Job progress" />
              ) : job.status === "succeeded" ? (
                "Done"
              ) : (
                "—"
              )}
            </Row>
            <Row label="Attempts">{job.attempts}</Row>
            <Row label="Created">
              <Time iso={job.createdAt} />
            </Row>
            <Row label="Started">
              <Time iso={job.startedAt} />
            </Row>
            <Row label="Finished">
              <Time iso={job.finishedAt} />
            </Row>
          </dl>
          {job.error && (
            <div className="mt-4">
              <Alert title="Error">
                <p className="break-words whitespace-pre-wrap">{job.error}</p>
              </Alert>
            </div>
          )}
        </Card>
        <JobResult job={job} />
      </div>
      <ConfirmDialog
        open={confirmCancel}
        onOpenChange={(open) => busy !== "cancel" && setConfirmCancel(open)}
        title="Cancel this job?"
        confirmLabel="Cancel job"
        tone="danger"
        busy={busy === "cancel"}
        onConfirm={() => act("cancel")}
      >
        <p>
          {job.type === "attachment_import"
            ? "The job stops. The photos and files it has added so far stay, and the import can be undone in the layer's Data tab."
            : job.type === "attachment_import_read"
              ? "The job stops, and the import ends with it. Nothing has been added. To go on later, send the zip again."
              : "The job stops, and anything it created so far is removed. You can retry it later."}
        </p>
        {actionError && (
          <div className="mt-3">
            <Alert>{actionError}</Alert>
          </div>
        )}
      </ConfirmDialog>
    </div>
  );
}

/**
 * What the job worked on and produced: its upload, its layer, and for a finished job what it
 * made (an ingest's layers, a build's file) or removed (a purge's tiles, a cleanup's files).
 */
function JobResult({ job }: { job: Job }) {
  // The zip of a photo import isn't one of the files, and is deleted when the import ends (D-190).
  const isPhotoImport = isPhotoImportType(job.type);
  const refused = refusal(job.result);
  const uploadId = isPhotoImport ? null : job.uploadId;
  const upload = useSWR<UploadDetail, ApiError>(
    uploadId ? `/api/uploads/${encodeURIComponent(uploadId)}` : null,
  );
  const isPurge = job.type === "tile_cache_purge";
  const isBuild = job.type === "vector_tile_build";
  const isRaster = job.type === "raster_build";
  const isCreate = job.type === "layer_create";
  const isFieldChange = job.type === "layer_fields";
  const isCleanup = job.type === "cleanup";
  const succeeded = job.status === "succeeded";
  const layerIds = succeeded ? job.layerIds : [];
  // A raster's new layer may be named among the layers it made rather than on the job (M12).
  const ownLayerId = job.layerId ?? (isRaster || isCreate ? (layerIds[0] ?? null) : null);
  // A purge or build names its layer only by id: fetch the title (the layer may be gone).
  const namedLayer = useSWR<{ layer: Layer }, ApiError>(
    (isPurge || isBuild || isRaster || isCreate || isFieldChange) && ownLayerId
      ? `/api/layers/${encodeURIComponent(ownLayerId)}`
      : null,
  );
  const titles = new Map(upload.data?.layers.map((layer) => [layer.id, layer.title]));
  if (namedLayer.data) titles.set(namedLayer.data.layer.id, namedLayer.data.layer.title);
  const deleted = succeeded ? job.result?.deleted : undefined;
  const built = succeeded && isBuild ? buildResultText(job.result) : null;
  const cleaned = succeeded && isCleanup ? cleanupResultText(job.result) : null;
  const skipped =
    succeeded && job.type === "vector_ingest" ? (job.result?.skipped_features ?? 0) : 0;
  const readAs = succeeded && job.type === "vector_ingest" ? readAsText(job.result?.read_as) : null;

  if (!uploadId && layerIds.length === 0 && !job.layerId && !isPurge && !cleaned) {
    return null;
  }

  return (
    <Card title="Result">
      <dl className="divide-y divide-neutral-100 text-sm">
        {isPhotoImport && job.layerId && (
          <Row label="Photos">
            <Link href={`/layers/${job.layerId}/photos`} className="text-link hover:underline">
              See the layer's imports
            </Link>
          </Row>
        )}
        {isPhotoImport && refused !== null && <Row label="Refused">{refused}</Row>}
        {uploadId && (
          <Row label="Upload">
            <Link href={`/files/uploads/${uploadId}`} className="text-link hover:underline">
              {upload.data?.upload.filename ?? "Open the upload"}
            </Link>
          </Row>
        )}
        {layerIds.length > 0 ? (
          <Row label={layerIds.length === 1 ? "Layer" : "Layers"}>
            <ul className="space-y-1">
              {layerIds.map((layerId) => (
                <li key={layerId}>
                  <Link href={`/layers/${layerId}`} className="text-link hover:underline">
                    {titles.get(layerId) ?? `Layer ${layerId.slice(0, 8)}`}
                  </Link>
                </li>
              ))}
            </ul>
          </Row>
        ) : (
          job.layerId &&
          job.type !== "drop_uploaded_table" && (
            <Row label="Layer">
              <Link href={`/layers/${job.layerId}`} className="text-link hover:underline">
                {titles.get(job.layerId) ?? `Layer ${job.layerId.slice(0, 8)}`}
              </Link>
            </Row>
          )
        )}
        {isPurge && !job.layerId && <Row label="Layers">All layers (scheduled sweep)</Row>}
        {skipped > 0 && <Row label="Rows">{skippedText(skipped)}</Row>}
        {readAs && <Row label="Text">{readAs}</Row>}
        {built && <Row label="Build">{built}</Row>}
        {isRaster && job.status === "running" && <Row label="Step">{rasterStep(job.progress)}</Row>}
        {cleaned && <Row label="Files">{cleaned}</Row>}
        {typeof deleted === "number" && (
          <Row label="Tiles">
            {deletedText(deleted)}
            {!job.layerId && typeof job.result?.layers === "number" && (
              <> from {job.result.layers === 1 ? "1 layer" : `${job.result.layers} layers`}</>
            )}
          </Row>
        )}
      </dl>
      {succeeded &&
        job.type === "vector_ingest" &&
        hintLayerIds(job).map((layerId) => (
          <NewLayerHint key={layerId} layerId={layerId} named={layerIds.length > 1} />
        ))}
      {succeeded && job.result?.team_gone === true && (
        <div className="mt-4">
          <Alert tone="warning">
            The team was deleted during the upload, so only admins can see this layer.
          </Alert>
        </div>
      )}
    </Card>
  );
}

/** The layers a finished load made or filled, a few at most: each is asked for once. */
const hintLayerIds = (job: Job): string[] =>
  (job.layerIds.length > 0 ? job.layerIds : job.layerId ? [job.layerId] : []).slice(0, 5);

/** Right after a load: a large layer is read live, so its map may be empty. Say it here. */
function NewLayerHint({ layerId, named }: { layerId: string; named: boolean }) {
  const { data } = useSWR<{ layer: Layer }, ApiError>(`/api/layers/${encodeURIComponent(layerId)}`);
  if (!data) return null;
  return (
    <div className="mt-4 empty:hidden">
      <LargeLayerHint layer={data.layer} subject={named ? `“${data.layer.title}”` : undefined} />
    </div>
  );
}

/** The step of a raster build, from its progress (contract: 5, 40, 85 and 100 %). */
export function rasterStep(progress: number): string {
  if (progress < 0.05) return "Inspecting the raster";
  if (progress < 0.4) return "Writing the Cloud-Optimized GeoTIFF";
  if (progress < 0.85) return "Making the tiles";
  return "Uploading the files";
}
