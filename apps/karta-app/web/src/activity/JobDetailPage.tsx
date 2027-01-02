import { lazy, Suspense, useState } from "react";
import { LuMap, LuRotateCcw, LuX } from "react-icons/lu";
import useSWR, { useSWRConfig } from "swr";
import { Link, useSearch } from "wouter";
import { ApiError, api, NO_DATA } from "../api/client.ts";
import type { Job, Layer, LayerRef, LayerSchedule, UploadDetail } from "../api/types.ts";
import { LargeLayerHint } from "../layers/LargeLayerHint.tsx";
import { scheduleKey } from "../layers/schedule.ts";
import { Card } from "../layers/shared.tsx";
import { isPhotoImport as isPhotoImportType, refusal } from "../photoImport/notices.ts";
import { type LayerRecipe, recipeKey } from "../recipes/api.ts";
import {
  Alert,
  Button,
  ButtonLink,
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
  needsSystem,
  progressInJob,
  readAsText,
  recipeResultText,
  skippedText,
  Time,
  usePolledSWR,
} from "./shared.tsx";

// Rarely needed, so they aren't in the panel's first load.
const LoadWithSystem = lazy(() => import("../uploads/LoadWithSystem.tsx"));
const QgisStyles = lazy(() => import("./QgisStyles.tsx"));

const toMessage = (error: unknown) =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

/** Jobs › one job: status, times, the full error, results, retry and cancel, for whoever may see it (D-169). */
export function JobDetailPage({ id }: { id: string }) {
  const { data, error, isLoading } = usePolledSWR<JobAnswer>(
    `/api/jobs/${encodeURIComponent(id)}`,
    jobRefreshInterval,
    { matchEvent: (event) => event.id === id, progressIn: progressInJob },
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
  return <JobDetail job={data.job} layers={data.layers} />;
}

/** GET /api/jobs/:id, and what a retry and a cancel answer. */
interface JobAnswer {
  job: Job;
  /** Its layers that are still there and that the person reads, with their titles. */
  layers: LayerRef[];
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-3 gap-3 py-2">
      <dt className="text-neutral-500">{label}</dt>
      <dd className="col-span-2 text-neutral-900">{children}</dd>
    </div>
  );
}

/** That a layer which follows its sources is made again all the same (D-253), while it is behind them. */
function ComesBack({ layerId }: { layerId: string }) {
  const recipe = useSWR<LayerRecipe>(recipeKey(layerId)).data;
  const schedule = useSWR<{ schedule: LayerSchedule | null }>(scheduleKey(layerId)).data?.schedule;
  if (!recipe?.follow || recipe.current || recipe.stopped || schedule?.enabled === false) {
    return null;
  }
  return (
    <p className="mt-3">
      It follows its sources, and one of them has changed: it is made again after about 10 minutes.
      To stop it for good, choose Pause on{" "}
      <Link href={`/layers/${layerId}`} className="link-inline">
        the layer's page
      </Link>
      .
    </p>
  );
}

/** For an upload that was started in a map's editor (`?map=`): back to it, with the new layers (D-267). */
function BackToMap({ job, layers }: JobAnswer) {
  const mapId = new URLSearchParams(useSearch()).get("map");
  if (!mapId) return null;
  const done = job.status === "succeeded" && layers.length > 0;
  const add = done ? `?add=${layers.map(({ id }) => encodeURIComponent(id)).join(",")}` : "";
  const what = layers.length === 1 ? "The new layer" : "The new layers";
  return (
    <div className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-neutral-200 bg-surface p-4">
      <p className="text-sm text-neutral-700">
        {done
          ? `${what} can go on your map now.`
          : isJobActive(job)
            ? "When this is done, you can go back to your map with the new layer."
            : "There is no new layer for your map."}
      </p>
      {!isJobActive(job) && (
        <ButtonLink
          href={`/maps/${encodeURIComponent(mapId)}${add}`}
          variant={done ? "primary" : "secondary"}
        >
          <LuMap className="size-4" aria-hidden />
          Back to your map
        </ButtonLink>
      )}
    </div>
  );
}

function JobDetail({ job, layers }: JobAnswer) {
  const { mutate } = useSWRConfig();
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [busy, setBusy] = useState<"retry" | "cancel" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  // Loading it again as it was would fail again: the system is asked for beside the error.
  const asksSystem = needsSystem(job);
  const canRetry = canRetryJob(job) && !asksSystem;
  const canCancel = isJobActive(job);

  async function act(action: "retry" | "cancel") {
    setBusy(action);
    setActionError(null);
    try {
      const result = await api<JobAnswer>(`/api/jobs/${job.id}/${action}`, { method: "POST" });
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
      <BackToMap job={job} layers={layers} />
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
          {asksSystem && (
            <div className="mt-4 min-h-32">
              <Suspense>
                <LoadWithSystem job={job} />
              </Suspense>
            </div>
          )}
        </Card>
        <JobResult job={job} layers={layers} />
        {job.status === "succeeded" && job.result?.styles && (
          <Suspense>
            <QgisStyles job={job} layers={layers} />
          </Suspense>
        )}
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
              : job.type === "recipe_run" && job.layerId
                ? "The job stops. The layer keeps the data it had."
                : "The job stops, and anything it created so far is removed. You can retry it later."}
        </p>
        {confirmCancel && job.type === "recipe_run" && job.layerId && (
          <ComesBack layerId={job.layerId} />
        )}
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
function JobResult({ job, layers }: JobAnswer) {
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
  const isCleanup = job.type === "cleanup";
  const succeeded = job.status === "succeeded";
  const layerIds = succeeded ? job.layerIds : [];
  // The job says only ids: the titles come with it, for the layers that the person can open.
  const titles = new Map(layers.map((layer) => [layer.id, layer.title]));
  const named = (layerId: string) => {
    const title = titles.get(layerId);
    return title === undefined ? (
      <span className="text-neutral-600">A layer that is gone, or that you can't see</span>
    ) : (
      <Link href={`/layers/${layerId}`} className="text-link hover:underline">
        {title}
      </Link>
    );
  };
  const deleted = succeeded ? job.result?.deleted : undefined;
  const built = succeeded && isBuild ? buildResultText(job.result) : null;
  const cleaned = succeeded && isCleanup ? cleanupResultText(job.result) : null;
  const skipped =
    succeeded && job.type === "vector_ingest" ? (job.result?.skipped_features ?? 0) : 0;
  const recipe = succeeded && job.type === "recipe_run" ? recipeResultText(job.result) : null;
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
                <li key={layerId}>{named(layerId)}</li>
              ))}
            </ul>
          </Row>
        ) : (
          job.layerId &&
          job.type !== "drop_uploaded_table" && <Row label="Layer">{named(job.layerId)}</Row>
        )}
        {isPurge && !job.layerId && <Row label="Layers">All layers (scheduled sweep)</Row>}
        {skipped > 0 && <Row label="Rows">{skippedText(skipped)}</Row>}
        {recipe && <Row label="Features">{recipe}</Row>}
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
        (job.type === "vector_ingest" || job.type === "recipe_run") &&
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
