/**
 * Replace data… (D-116): upload a new file for a layer made from an upload.
 * The file goes up like any upload; /complete names the layer, and the job
 * loads the new data, checks it against what depends on the old columns, and
 * swaps it in (D-117). A published vector layer is then rebuilt (D-118).
 * The dialog follows the job and summarises its result; closing it while the
 * job runs does not stop the job, and opening it again shows where it is.
 * A vector file is read in its own coordinate system, or in one chosen here; a load that
 * failed for want of it is tried again from here too (D-281).
 * A publisher's file belongs to a team of theirs that manages the layer (D-169),
 * and only an admin removes a row rule, so a publisher is told what then stops.
 * The new data removes the features' photos and files, so that is asked first (D-186).
 */
import { Dialog } from "@base-ui/react/dialog";
import { useEffect, useId, useRef, useState } from "react";
import useSWR, { useSWRConfig } from "swr";
import { Link } from "wouter";
import {
  isJobActive,
  JobProgress,
  JobStatusBadge,
  jobRefreshInterval,
  needsSystem,
  progressInJob,
  readAsText,
  skippedText,
  usePolledSWR,
} from "../activity/shared.tsx";
import { useTeams } from "../api/access.ts";
import { ApiError, NO_DATA } from "../api/client.ts";
import type { Job, Layer, ReingestResult, UploadSettings } from "../api/types.ts";
import { filesText } from "../attachments/files.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { APP_NAME } from "../brand/name.ts";
import { Alert, Button, Checkbox, ProgressBar, Spinner, TextField } from "../ui/index.tsx";
import { SystemOptions, useSystemChoice } from "../uploads/CoordinateSystem.tsx";
import LoadWithSystem from "../uploads/LoadWithSystem.tsx";
import { roomProblem, StorageLine, useStorage } from "../uploads/storage.tsx";
import {
  checkFile,
  extensionOf,
  formatBytes,
  isAbortError,
  StorageError,
  takesSystem,
  type UploadProgress,
  uploadFile,
} from "../uploads/uploadFile.ts";
import { canHaveAttachments, useAttachmentSummary } from "./attachmentSummary.ts";
import { layerMessage } from "./messages.ts";
import { useReloadLayerData } from "./shared.tsx";

const SETTINGS_KEY = "/api/uploads/settings";

/**
 * More photos and files than were agreed to: counted anew before the file is
 * sent, or added while it was. Asked again, with their number (D-186).
 */
interface Lost {
  count: number;
  /** Whether the file has been sent by now. */
  sent: boolean;
  answer: (agreed: boolean) => void;
}

type Phase =
  | { phase: "form" }
  | {
      phase: "uploading";
      file: File;
      progress: UploadProgress;
      cancelling: boolean;
      lost: Lost | null;
    }
  | { phase: "job"; jobId: string };

/** The extensions a layer of this kind takes; a .zip is allowed for both (its kind is sent). */
export function replaceExtensions(settings: UploadSettings, kind: Layer["kind"]): string[] {
  const own = kind === "raster" ? settings.rasterExtensions : settings.vectorExtensions;
  return [...new Set([...own, ".zip"])];
}

/** What happens to the served layer once the data is replaced, by mode. */
function modeNote(layer: Layer): string {
  if (layer.kind === "raster") {
    return "The raster is processed again from the new file; the current files serve until then.";
  }
  if (layer.mode === "published") {
    return "The layer is rebuilt automatically; the current build serves until then.";
  }
  if (layer.mode === "cached") return "Cached tiles are rebuilt.";
  return "Maps show the new data at once.";
}

const errorText = (error: unknown) =>
  error instanceof StorageError ? error.message : layerMessage(error);

export function ReplaceDataDialog({
  layer,
  open,
  onOpenChange,
}: {
  layer: Layer;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { mutate } = useSWRConfig();
  const reloadLayerData = useReloadLayerData(layer);
  const canAdminister = can(useCurrentUser(), "administer");
  const team = canAdminister ? undefined : layer.managedBy[0];
  const settings = useSWR<UploadSettings, ApiError>(open ? SETTINGS_KEY : null);
  const { storage, admin, reload: reloadStorage, fresh: freshStorage } = useStorage(open);
  const [state, setState] = useState<Phase>({ phase: "form" });
  const [file, setFile] = useState<File | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sourceTable, setSourceTable] = useState("");
  const [allowDropped, setAllowDropped] = useState(false);
  // Counted each time the dialog opens. If that fails, the server still refuses and says how many.
  const canLoseFiles = canHaveAttachments(layer);
  const summary = useAttachmentSummary(open && canLoseFiles ? layer.id : null);
  const fileCount = summary.data?.count ?? 0;
  const [agreedCount, setAgreedCount] = useState<number | null>(null);
  // Agreed to losing this many: with another number the tick is gone.
  const dropFiles = fileCount > 0 && agreedCount === fileCount;
  const counted = !canLoseFiles || summary.data !== undefined || summary.error !== undefined;
  const system = useSystemChoice();
  const controller = useRef<AbortController | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const inputId = useId();
  const helpId = useId();
  const chosenId = useId();
  const allowHelpId = useId();

  // The job is followed while the dialog is closed too, so its end still refreshes the layer.
  const jobId = state.phase === "job" ? state.jobId : null;
  const jobKey = jobId ? `/api/jobs/${jobId}` : null;
  const jobData = usePolledSWR<{ job: Job }>(jobKey, jobRefreshInterval, {
    matchEvent: (event) => event.id === jobId,
    progressIn: progressInJob,
  });
  const job = jobData.data?.job ?? null;
  const finished = job !== null && !isJobActive(job);

  // Leaving the page cancels an upload in progress.
  useEffect(() => () => controller.current?.abort(), []);

  // When the job ends, everything about the layer may have changed: reload it. A job that was
  // loaded again ends a second time.
  const reload = useRef(reloadLayerData);
  reload.current = reloadLayerData;
  const refreshed = useRef<string | null>(null);
  useEffect(() => {
    const ended = job && `${job.id} ${job.finishedAt}`;
    if (!finished || !job || refreshed.current === ended) return;
    refreshed.current = ended;
    void reload.current();
  }, [finished, job]);

  function reset() {
    setState({ phase: "form" });
    setFile(null);
    setProblem(null);
    setError(null);
    setSourceTable("");
    setAllowDropped(false);
    setAgreedCount(null);
    system.reset();
  }

  const allowed = settings.data ? replaceExtensions(settings.data, layer.kind) : [];
  const vector = layer.kind === "vector";
  const asksSystem = (chosen: File) =>
    vector && settings.data !== undefined && takesSystem(chosen.name, settings.data);

  async function choose(picked: File | undefined) {
    if (!picked || !settings.data) return;
    const upload = settings.data;
    setError(null);
    system.reset();
    const extension = extensionOf(picked.name);
    // Asked again first: a page left open must not judge by an old number.
    const noRoom = roomProblem(picked, await freshStorage(), { admin });
    // Or a smaller file that replaces a larger one is refused without a reason.
    const tooMuch =
      noRoom && `${noRoom} The new file needs room beside the present one until it is loaded.`;
    const why = allowed.includes(extension)
      ? (checkFile(picked, upload, allowed) ?? tooMuch)
      : `“${picked.name}” is not a ${vector ? "vector" : "raster"} file. Upload one of: ${allowed.join(", ")}.`;
    setProblem(why);
    setFile(why ? null : picked);
    if (inputRef.current) inputRef.current.value = "";
  }

  async function start() {
    if (!file) return;
    const asked = asksSystem(file);
    if (asked && !system.check()) return;
    const sourceSrid = asked ? system.srid : undefined;
    const abort = new AbortController();
    controller.current = abort;
    setError(null);
    setState({
      phase: "uploading",
      file,
      progress: { loaded: 0, total: file.size },
      cancelling: false,
      lost: null,
    });
    // How many photos and files they agreed to lose, at most.
    let agreed = dropFiles ? fileCount : 0;
    try {
      const table = sourceTable.trim();
      const { upload, job: started } = await uploadFile(file, {
        signal: abort.signal,
        replaceLayerId: layer.id,
        ...(team ? { teamId: team.id } : {}),
        ...(extensionOf(file.name) === ".zip" ? { kind: layer.kind } : {}),
        ...(vector && table ? { sourceTable: table } : {}),
        ...(vector && allowDropped ? { allowDroppedColumns: true } : {}),
        onAttachmentsLost: (count, sent) =>
          new Promise((resolve) => {
            // As many as they ticked or agreed to before the file went, or fewer.
            if (count <= agreed) {
              resolve(true);
              return;
            }
            const answer = (yes: boolean) => {
              if (yes) agreed = count;
              setState((current) =>
                current.phase === "uploading" ? { ...current, lost: null } : current,
              );
              resolve(yes);
            };
            setState((current) =>
              current.phase === "uploading"
                ? { ...current, lost: { count, sent, answer } }
                : current,
            );
          }),
        ...(sourceSrid !== undefined ? { sourceSrid } : {}),
        onProgress: (progress) =>
          setState((current) =>
            current.phase === "uploading" && current.file === file
              ? { ...current, progress }
              : current,
          ),
      });
      controller.current = null;
      await mutate(`/api/jobs/${started.id}`, { job: started }, { revalidate: false });
      void mutate("/api/jobs");
      void mutate("/api/uploads");
      void mutate(`/api/uploads/${upload.id}`);
      reloadStorage();
      setState({ phase: "job", jobId: started.id });
    } catch (caught) {
      controller.current = null;
      reloadStorage();
      setState({ phase: "form" });
      if (abort.signal.aborted && isAbortError(caught)) {
        setError(null);
        return;
      }
      // They chose to keep the photos and files.
      if (caught instanceof ApiError && caught.code === "attachments_lost") {
        void summary.mutate();
        return;
      }
      // An SRID PostGIS does not know: say so beside the field.
      if (system.refuse(caught)) return;
      setError(errorText(caught));
    }
  }

  function cancelUpload() {
    if (state.phase !== "uploading") return;
    setState({ ...state, cancelling: true, lost: null });
    controller.current?.abort();
  }

  const uploading = state.phase === "uploading";

  function changeOpen(next: boolean) {
    // An upload is cancelled with its own button, not by clicking outside.
    if (uploading) return;
    // Closing after the job ended: the next opening starts afresh.
    if (!next && state.phase === "job" && finished) reset();
    onOpenChange(next);
  }

  return (
    <Dialog.Root open={open} onOpenChange={changeOpen}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 bg-black/30" />
        <Dialog.Popup className="fixed top-1/2 left-1/2 max-h-[calc(100vh-2rem)] w-[min(32rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-lg bg-surface p-5 shadow-xl">
          <Dialog.Title className="text-base font-semibold text-neutral-900">
            Replace the data of “{layer.title}”
          </Dialog.Title>
          <Dialog.Description className="mt-1 text-sm text-neutral-600">
            Upload a new file for this layer. Its styles, permissions and maps stay; {APP_NAME}{" "}
            checks that they still fit the new data.
          </Dialog.Description>

          {state.phase === "job" ? (
            <JobView layer={layer} job={job} loadError={jobData.error} />
          ) : state.phase === "uploading" ? (
            <div className="mt-4 space-y-3">
              <p role="status" className="text-sm text-neutral-800">
                {state.cancelling ? "Cancelling" : "Uploading"}{" "}
                <span className="font-medium break-all">{state.file.name}</span>
                {state.cancelling ? "…" : ` (${formatBytes(state.file.size)})`}
              </p>
              <ProgressBar
                value={
                  state.progress.total > 0 ? state.progress.loaded / state.progress.total : null
                }
                label="Upload progress"
                valueText={`${formatBytes(state.progress.loaded)} of ${formatBytes(state.progress.total)}`}
              />
              {state.lost && (
                <Alert tone="warning" title="Photos and files would be removed">
                  <p>
                    The layer's features have {filesText(state.lost.count)} by now. The new data
                    removes all of them, and they can't be restored.{" "}
                    {state.lost.sent
                      ? "The new file is already sent."
                      : "The new file isn't sent yet."}
                  </p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <Button variant="danger" onClick={() => state.lost?.answer(true)}>
                      Remove them and replace
                    </Button>
                    <Button onClick={() => state.lost?.answer(false)}>Keep them</Button>
                  </div>
                </Alert>
              )}
            </div>
          ) : settings.isLoading ? (
            <div className="flex justify-center py-6">
              <Spinner label="Loading upload settings" />
            </div>
          ) : !settings.data ? (
            <div className="mt-4">
              <Alert title="Uploads are not available">{settings.error?.message ?? NO_DATA}</Alert>
            </div>
          ) : (
            <form
              className="mt-4 space-y-4"
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                void start();
              }}
            >
              <div className="flex flex-col gap-1">
                <label htmlFor={inputId} className="text-sm font-medium text-neutral-800">
                  New file
                </label>
                <input
                  ref={inputRef}
                  id={inputId}
                  type="file"
                  accept={allowed.join(",")}
                  aria-describedby={file ? `${helpId} ${chosenId}` : helpId}
                  // The input is emptied after each choice, so that the same file can be chosen
                  // again: its own "No file chosen" would contradict the name shown below.
                  className="w-fit max-w-full text-sm text-transparent file:mr-3 file:rounded-md file:border file:border-neutral-300 file:bg-surface file:px-3 file:py-1.5 file:text-sm file:font-medium file:text-neutral-800 hover:file:bg-neutral-50"
                  onChange={(event) => void choose(event.target.files?.[0])}
                />
                <p id={helpId} className="text-xs text-neutral-500">
                  {allowed.join(", ")}, up to {formatBytes(settings.data.maxBytes)}.
                  {vector
                    ? " A Shapefile goes in a .zip with its .shp, .dbf, .shx and .prj files."
                    : " A raster with sidecar files goes in a .zip."}
                </p>
                <StorageLine storage={storage} />
                {file && (
                  <p id={chosenId} className="text-sm">
                    <span className="font-medium break-all text-neutral-900">{file.name}</span>{" "}
                    <span className="text-neutral-500">{formatBytes(file.size)}</span>
                  </p>
                )}
              </div>
              {problem && <Alert title="This file cannot be used">{problem}</Alert>}

              {file && asksSystem(file) && <SystemOptions filename={file.name} {...system.field} />}

              {vector && (
                <TextField
                  label="Table in the file"
                  description="Only for files with several tables, e.g. a GeoPackage: the one to load."
                  value={sourceTable}
                  maxLength={1000}
                  onChange={(event) => setSourceTable(event.target.value)}
                />
              )}

              {vector && (
                <div>
                  <Checkbox
                    label={
                      <span className="font-medium">
                        {canAdminister
                          ? "Remove permissions and settings that no longer fit"
                          : "Reset settings that no longer fit"}
                      </span>
                    }
                    checked={allowDropped}
                    aria-describedby={allowHelpId}
                    onCheckedChange={setAllowDropped}
                  />
                  <p id={allowHelpId} className="mt-1 ml-6 text-xs text-neutral-500">
                    When a column the layer depends on is missing from the new file, the replace
                    stops unless this is on.{" "}
                    {canAdminister
                      ? "With it on, teams whose row rule uses a missing column lose access to the layer, and a feature-id column or time attribute that is gone is reset."
                      : "With it on, a feature-id column or time attribute that is gone is reset. If a team's row rule uses a missing column, the replace still stops: only an admin can remove a rule."}
                  </p>
                </div>
              )}

              <p className="rounded-md bg-neutral-50 p-2 text-sm text-neutral-700">
                {modeNote(layer)}
              </p>

              {fileCount > 0 && (
                <Alert tone="warning" title="Photos and files are removed">
                  <p className="mb-2">
                    The layer's features have {filesText(fileCount)}. The new data removes all of
                    them, and they can't be restored.
                  </p>
                  <Checkbox
                    label={`Remove ${filesText(fileCount)}`}
                    checked={dropFiles}
                    onCheckedChange={(checked) => setAgreedCount(checked ? fileCount : null)}
                  />
                </Alert>
              )}

              {error && <Alert title="The data could not be replaced">{error}</Alert>}

              <div className="flex justify-end gap-2">
                <Dialog.Close render={<Button variant="secondary" />}>Cancel</Dialog.Close>
                <Button
                  type="submit"
                  variant="primary"
                  disabled={!file || !counted || (fileCount > 0 && !dropFiles)}
                >
                  Upload and replace
                </Button>
              </div>
            </form>
          )}

          {state.phase === "uploading" && (
            <div className="mt-5 flex justify-end">
              <Button onClick={cancelUpload} busy={state.cancelling}>
                Cancel upload
              </Button>
            </div>
          )}
          {state.phase === "job" && (
            <div className="mt-5 flex justify-end gap-2">
              {finished && job?.status !== "succeeded" && (
                <Button onClick={reset}>Try another file</Button>
              )}
              <Dialog.Close
                render={
                  <Button
                    variant={finished && !(job && needsSystem(job)) ? "primary" : "secondary"}
                  />
                }
              >
                Close
              </Dialog.Close>
            </div>
          )}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function JobView({
  layer,
  job,
  loadError,
}: {
  layer: Layer;
  job: Job | null;
  loadError: ApiError | undefined;
}) {
  if (!job) {
    return loadError ? (
      <div className="mt-4">
        <Alert title="The job could not be loaded">{loadError.message}</Alert>
      </div>
    ) : (
      <div className="flex justify-center py-6">
        <Spinner label="Loading the job" />
      </div>
    );
  }
  const jobLink = (
    <Link href={`/jobs/${job.id}`} className="link-inline">
      Open the job
    </Link>
  );
  if (isJobActive(job)) {
    return (
      <div className="mt-4 space-y-2">
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <JobStatusBadge status={job.status} />
          <JobProgress job={job} />
          {jobLink}
        </div>
        <p role="status" className="text-sm text-neutral-600">
          {job.status === "queued" ? "Waiting to start." : "Loading the new data."} You can close
          this; the job goes on.
        </p>
      </div>
    );
  }
  if (job.status !== "succeeded") {
    return (
      <div className="mt-4 space-y-2">
        <Alert
          title={job.status === "cancelled" ? "The replace was cancelled" : "The replace failed"}
        >
          <p className="whitespace-pre-line">{job.error ?? "The layer is unchanged."}</p>
        </Alert>
        {needsSystem(job) && <LoadWithSystem job={job} />}
        <p className="text-sm text-neutral-600">The layer still serves its old data. {jobLink}</p>
      </div>
    );
  }
  return (
    <div className="mt-4 space-y-3">
      <Alert tone="success" title="The data was replaced">
        {jobLink}
      </Alert>
      <ResultSummary layer={layer} result={(job.result ?? {}) as ReingestResult} />
    </div>
  );
}

const RESET_LABEL: Record<string, string> = {
  feature_id_column: "The feature-id column was reset to the primary key.",
  time_attribute: "The time attribute was cleared.",
};

const SETTINGS_SOURCE: Record<string, string> = {
  given: "the settings given",
  kept: "the layer's settings, kept",
  proposed: "new settings proposed for this file",
};

const count = (n: number) => n.toLocaleString();

function ResultSummary({ layer, result }: { layer: Layer; result: ReingestResult }) {
  const added = result.columns_added ?? [];
  const removed = result.columns_removed ?? [];
  const permissions = result.removed_permissions ?? [];
  const reset = result.reset ?? [];
  const warnings = result.style_warnings ?? [];
  const canAdminister = can(useCurrentUser(), "administer");
  const teams = useTeams(canAdminister && permissions.length > 0);
  const teamNames = [
    ...new Set(
      permissions.map(
        (permission) =>
          teams.data?.teams.find((team) => team.id === permission.team_id)?.name ??
          permission.team_id,
      ),
    ),
  ];
  const before = result.features_before ?? null;
  const after = result.features_after ?? null;
  const vector = layer.kind === "vector";

  return (
    <div className="space-y-3 text-sm">
      <dl className="divide-y divide-neutral-100 rounded-md border border-neutral-200">
        {vector && (
          <SummaryRow label="Columns added">
            {added.length > 0 ? <ColumnList columns={added} /> : "None"}
          </SummaryRow>
        )}
        {vector && (
          <SummaryRow label="Columns removed">
            {removed.length > 0 ? <ColumnList columns={removed} /> : "None"}
          </SummaryRow>
        )}
        {(before !== null || after !== null) && (
          <SummaryRow label="Features">
            {before === null ? "—" : count(before)} → {after === null ? "—" : count(after)}
          </SummaryRow>
        )}
        {typeof result.skipped_features === "number" && result.skipped_features > 0 && (
          <SummaryRow label="Rows">{skippedText(result.skipped_features)}</SummaryRow>
        )}
        {readAsText(result.read_as) && (
          <SummaryRow label="Text">{readAsText(result.read_as)}</SummaryRow>
        )}
        {result.settings_source && (
          <SummaryRow label="Processing">
            With {SETTINGS_SOURCE[result.settings_source] ?? result.settings_source}.
          </SummaryRow>
        )}
      </dl>

      {permissions.length > 0 && (
        <Alert
          tone="warning"
          title={`${count(permissions.length)} ${permissions.length === 1 ? "permission was" : "permissions were"} removed`}
        >
          Their row rules used columns that are gone.{" "}
          {teamNames.length === 1 ? "This team" : "These teams"} no longer{" "}
          {teamNames.length === 1 ? "reads" : "read"} the layer:{" "}
          <span className="font-medium">{teamNames.join(", ")}</span>.{" "}
          {canAdminister && (
            <Link href={`/layers/${layer.id}/permissions`} className="underline">
              Open Permissions
            </Link>
          )}
        </Alert>
      )}

      {reset.length > 0 && (
        <Alert tone="warning" title="Settings reset">
          <ul className="list-disc pl-5">
            {reset.map((name) => (
              <li key={name}>{RESET_LABEL[name] ?? name}</li>
            ))}
          </ul>
        </Alert>
      )}

      {warnings.length > 0 && (
        <Alert tone="warning" title="Some styles use columns that are gone">
          <ul aria-label="Style warnings" className="list-disc pl-5">
            {warnings.map((warning) => (
              <li key={warning.style_id}>
                <Link href={`/layers/${layer.id}/styles/${warning.style_id}`} className="underline">
                  {warning.style_name}
                </Link>
                : <ColumnList columns={warning.columns} />
              </li>
            ))}
          </ul>
        </Alert>
      )}

      {result.rebuild_job_id ? (
        <Alert tone="info" title="Rebuild started">
          The current build serves until the new one is ready.{" "}
          <Link href={`/layers/${layer.id}/publishing`} className="underline">
            Open the Publishing tab
          </Link>
        </Alert>
      ) : (
        vector &&
        layer.mode === "published" && (
          <Alert tone="info" title="A rebuild is already waiting">
            It builds the new data.{" "}
            <Link href={`/layers/${layer.id}/publishing`} className="underline">
              Open the Publishing tab
            </Link>
          </Alert>
        )
      )}
    </div>
  );
}

function SummaryRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex justify-between gap-3 px-3 py-1.5">
      <dt className="text-neutral-600">{label}</dt>
      <dd className="text-right text-neutral-900">{children}</dd>
    </div>
  );
}

function ColumnList({ columns }: { columns: string[] }) {
  return <span className="font-mono">{columns.join(", ")}</span>;
}
