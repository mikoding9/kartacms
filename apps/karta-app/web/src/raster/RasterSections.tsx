/**
 * The Overview sections of an uploaded raster layer (D-102 to D-106): what
 * the file is, its current settings with Reprocess (admins), its files and
 * downloads, and the build history (admins).
 */
import { useEffect, useRef, useState } from "react";
import { LuDownload, LuRefreshCw, LuX } from "react-icons/lu";
import { useSWRConfig } from "swr";
import { Link } from "wouter";
import {
  isJobActive,
  JobProgress,
  JobStatusBadge,
  POLL_MS,
  usePolledSWR,
  zoomRange,
} from "../activity/shared.tsx";
import { ApiError, api } from "../api/client.ts";
import type { Job, Layer, LayerBuilds } from "../api/types.ts";
import { layerExportable } from "../exports/formats.ts";
import { buildsKey, HistorySection } from "../layers/PublishingTab.tsx";
import { Card } from "../layers/shared.tsx";
import { Alert, Button, ConfirmDialog, TableSkeleton } from "../ui/index.tsx";
import { formatBytes } from "../uploads/uploadFile.ts";
import { ReprocessDialog } from "./ReprocessDialog.tsx";
import { cogDownloadUrl, describeSettings } from "./raster.ts";

const toMessage = (error: unknown) =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

const isBuilding = (data: LayerBuilds | undefined) =>
  data?.activeJob != null && isJobActive(data.activeJob);

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-3 gap-3 py-2">
      <dt className="text-neutral-500">{label}</dt>
      <dd className="col-span-2 text-neutral-900">{children}</dd>
    </div>
  );
}

const number = (value: number | null | undefined) =>
  value == null ? "—" : value.toLocaleString(undefined, { maximumSignificantDigits: 6 });

/** The raster's inspection: size, bands, system, resolution and extent. */
export function RasterFileSection({ layer }: { layer: Layer }) {
  const inspection = layer.raster?.inspection;
  if (!inspection) {
    return (
      <Card title="Raster">
        <p className="text-sm text-neutral-600">No details yet.</p>
      </Card>
    );
  }
  const extent = (inspection.extent4326 ?? layer.extent)?.map((v) => v.toFixed(5)).join(", ");
  return (
    <Card title="Raster">
      <dl className="divide-y divide-neutral-100 text-sm">
        <Row label="Size">
          {inspection.width.toLocaleString()} × {inspection.height.toLocaleString()} pixels
        </Row>
        <Row label="Format">{inspection.driver}</Row>
        <Row label="System">
          <span className="font-mono text-xs">{inspection.crs ?? "—"}</span>
        </Row>
        <Row label="Resolution">
          {inspection.resolution
            ? inspection.resolution.map((value) => number(Math.abs(value))).join(" × ")
            : "—"}
        </Row>
        <Row label="Extent">
          {extent ? (
            <span className="font-mono text-xs" title="west, south, east, north (WGS84)">
              {extent}
            </span>
          ) : (
            "—"
          )}
        </Row>
        <Row label="Zooms">{zoomRange(layer.minZoom, layer.maxZoom)}</Row>
      </dl>
      <h3 className="mt-4 mb-2 text-sm font-medium text-neutral-800">
        Bands ({inspection.bands.length})
      </h3>
      <div className="overflow-x-auto rounded-md border border-neutral-200">
        <table className="w-full text-left text-sm">
          <caption className="sr-only">Bands</caption>
          <thead className="border-b border-neutral-200 bg-neutral-50 text-xs text-neutral-600">
            <tr>
              <th scope="col" className="px-3 py-1.5 font-medium">
                Band
              </th>
              <th scope="col" className="px-3 py-1.5 font-medium">
                Type
              </th>
              <th scope="col" className="px-3 py-1.5 font-medium">
                Nodata
              </th>
              <th scope="col" className="px-3 py-1.5 font-medium">
                Min / max
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-neutral-100">
            {inspection.bands.map((band) => (
              <tr key={band.index}>
                <td className="px-3 py-1.5">
                  {band.index}
                  {band.colorInterpretation && band.colorInterpretation !== "Undefined" && (
                    <span className="text-neutral-500"> {band.colorInterpretation}</span>
                  )}
                  {band.hasColorTable && <span className="text-neutral-500"> (colour table)</span>}
                </td>
                <td className="px-3 py-1.5 font-mono text-xs">{band.type}</td>
                <td className="px-3 py-1.5 tabular-nums">{number(band.nodata)}</td>
                <td className="px-3 py-1.5 tabular-nums">
                  {number(band.min)} / {number(band.max)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

/**
 * The current settings, the files and their downloads, and for admins
 * Reprocess with the build in progress.
 */
export function RasterProcessingSection({
  layer,
  canAdminister,
}: {
  layer: Layer;
  canAdminister: boolean;
}) {
  const { mutate } = useSWRConfig();
  const builds = usePolledSWR<LayerBuilds>(canAdminister ? buildsKey(layer.id) : null, (data) =>
    isBuilding(data) ? POLL_MS : 0,
  );
  const [open, setOpen] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const job = builds.data?.activeJob ?? null;
  const building = job !== null && isJobActive(job);
  const canDownload = layerExportable(layer, canAdminister);
  const settings = layer.raster?.settings;
  const proposed = layer.raster?.proposed;
  const sizes = layer.build?.sizes;

  // When a build stops running, the layer has a new build: reload it.
  const runningJobId = building ? job.id : null;
  const lastRunning = useRef<string | null>(null);
  useEffect(() => {
    if (lastRunning.current !== null && lastRunning.current !== runningJobId) {
      void mutate(`/api/layers/${layer.id}`);
      void mutate("/api/layers");
      void mutate(`/api/layers/${layer.id}/styles`);
    }
    lastRunning.current = runningJobId;
  }, [runningJobId, layer.id, mutate]);

  const storeJob = (next: Job) =>
    mutate(
      buildsKey(layer.id),
      (existing: LayerBuilds | undefined) => ({
        builds: existing?.builds ?? [],
        currentBuildId: existing?.currentBuildId ?? layer.currentBuildId,
        activeJob: next,
      }),
      { revalidate: false },
    );

  async function cancel() {
    if (!job) return;
    setCancelling(true);
    setCancelError(null);
    try {
      const result = await api<{ job: Job }>(`/api/jobs/${job.id}/cancel`, { method: "POST" });
      await storeJob(result.job);
      void mutate(buildsKey(layer.id));
      setConfirmCancel(false);
    } catch (caught) {
      setCancelError(toMessage(caught));
    } finally {
      setCancelling(false);
    }
  }

  return (
    <>
      <Card
        title="Processing"
        actions={
          canAdminister ? (
            <Button onClick={() => setOpen(true)} disabled={building || !layer.raster}>
              <LuRefreshCw className="size-4" aria-hidden />
              Reprocess
            </Button>
          ) : undefined
        }
      >
        <dl className="divide-y divide-neutral-100 text-sm">
          <Row label="Settings">{describeSettings(settings)}</Row>
          {canAdminister &&
            proposed &&
            describeSettings(proposed) !== describeSettings(settings) && (
              <Row label="Proposed">{describeSettings(proposed)}</Row>
            )}
          <Row label="COG">
            {sizes?.cog != null ? formatBytes(sizes.cog) : "—"}
            <span className="text-neutral-500"> Web Mercator</span>
          </Row>
          <Row label="Tiles">{sizes?.tiles != null ? formatBytes(sizes.tiles) : "—"}</Row>
        </dl>
        {(canDownload || canAdminister) && (
          <div className="mt-4 flex flex-wrap gap-4 text-sm">
            {canDownload && (
              <a
                href={cogDownloadUrl(layer.id)}
                className="inline-flex items-center gap-1 text-link hover:underline"
              >
                <LuDownload className="size-4" aria-hidden />
                Download COG
              </a>
            )}
            {/* D-101: the stored original, for admins only. */}
            {canAdminister && layer.uploadId && (
              <a
                href={`/api/layers/${encodeURIComponent(layer.id)}/upload/download`}
                className="inline-flex items-center gap-1 text-link hover:underline"
              >
                <LuDownload className="size-4" aria-hidden />
                Download original file
              </a>
            )}
          </div>
        )}
        {canAdminister && job && (
          <div className="mt-4 space-y-2 border-t border-neutral-100 pt-4">
            <h3 className="text-sm font-medium text-neutral-900">
              {building ? "Processing" : "Last processing"}
            </h3>
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <JobStatusBadge status={job.status} />
              <JobProgress job={job} />
              <Link href={`/jobs/${job.id}`} className="text-link hover:underline">
                Open the job
              </Link>
              {building && (
                <Button
                  variant="ghost"
                  onClick={() => {
                    setCancelError(null);
                    setConfirmCancel(true);
                  }}
                >
                  <LuX className="size-4" aria-hidden />
                  Cancel
                </Button>
              )}
            </div>
            {job.status === "failed" && (
              <Alert title="Processing failed">
                <p className="break-words whitespace-pre-wrap">
                  {job.error ?? "No error was recorded."}
                </p>
              </Alert>
            )}
            {job.status === "cancelled" && (
              <p className="text-sm text-neutral-600">Cancelled. The layer is served as before.</p>
            )}
          </div>
        )}
        {canAdminister && builds.isLoading && !builds.data && (
          <TableSkeleton label="Loading builds" columns={5} framed={false} />
        )}
      </Card>
      {canAdminister && (builds.data?.builds.length ?? 0) > 0 && builds.data && (
        <HistorySection data={builds.data} />
      )}
      {canAdminister && layer.raster && (
        <ReprocessDialog
          layer={layer}
          open={open}
          onOpenChange={setOpen}
          onStarted={(started) => void storeJob(started)}
        />
      )}
      <ConfirmDialog
        open={confirmCancel}
        onOpenChange={(next) => !cancelling && setConfirmCancel(next)}
        title="Cancel processing?"
        confirmLabel="Cancel processing"
        cancelLabel="Keep going"
        tone="danger"
        busy={cancelling}
        onConfirm={cancel}
      >
        <p>The layer is served as before.</p>
        {cancelError && (
          <div className="mt-3">
            <Alert>{cancelError}</Alert>
          </div>
        )}
      </ConfirmDialog>
    </>
  );
}
