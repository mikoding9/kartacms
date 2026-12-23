/**
 * Add layer › Upload a file: pick or drop a file, send it to storage, then follow its job.
 * A .zip may hold vector data or a raster: the panel asks, and says so on completion (M12).
 * A .csv takes the coordinate system of its x/y columns (D-119). The file and its
 * layers belong to a team (D-169): a publisher picks one of theirs, an admin any or none.
 */
import { type DragEvent, useEffect, useId, useRef, useState } from "react";
import { LuFileUp } from "react-icons/lu";
import useSWR, { useSWRConfig } from "swr";
import { useLocation } from "wouter";
import { TEAMS_KEY, useTeams } from "../api/access.ts";
import { ApiError } from "../api/client.ts";
import type { TeamRef, UploadSettings } from "../api/types.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { SESSION_KEY } from "../auth/session.ts";
import { APP_NAME } from "../brand/name.ts";
import { Card, cx, SelectField } from "../layers/shared.tsx";
import { Alert, Button, Fieldset, ProgressBar, Radio, RadioGroup, Spinner } from "../ui/index.tsx";
import { CsvOptions, parseSrid, SRID_INVALID } from "./CsvOptions.tsx";
import {
  acceptedExtensions,
  checkFile,
  extensionOf,
  formatBytes,
  isAbortError,
  isCsv,
  StorageError,
  type UploadProgress,
  uploadFile,
} from "./uploadFile.ts";

type State =
  | { phase: "idle"; notice?: { tone: "error" | "info"; title?: string; text: string } }
  | { phase: "ready"; file: File; kind: "vector" | "raster" }
  | { phase: "uploading"; file: File; progress: UploadProgress; cancelling: boolean };

export function UploadPanel() {
  const user = useCurrentUser();
  const canAdminister = can(user, "administer");
  const noTeam = !canAdminister && user.teams.length === 0;
  const settings = useSWR<UploadSettings, ApiError>(noTeam ? null : "/api/uploads/settings");
  const allTeams = useTeams(canAdminister);

  if (noTeam) {
    return (
      <Alert tone="info" title="You need a team to upload">
        An uploaded file and its layers belong to a team, and you're not in one yet. Ask an admin to
        add you to a team.
      </Alert>
    );
  }

  if (settings.isLoading || allTeams.isLoading) {
    return (
      <div className="flex justify-center py-12">
        <Spinner label="Loading upload settings" />
      </div>
    );
  }
  if (!settings.data) {
    return (
      <Alert title="Uploads are not available">
        {settings.error?.message ?? "No settings received."}
      </Alert>
    );
  }
  // Without the list the file would quietly go to no team.
  if (canAdminister && !allTeams.data) {
    return (
      <Alert title="The teams could not be loaded">
        <p>You can upload once they are here, so that the file goes to the team you mean.</p>
        <Button
          className="mt-2"
          onClick={() => void allTeams.mutate()}
          busy={allTeams.isValidating}
        >
          Retry
        </Button>
      </Alert>
    );
  }
  return (
    <Uploader
      settings={settings.data}
      teams={canAdminister ? (allTeams.data?.teams ?? []) : user.teams}
      teamRequired={!canAdminister}
    />
  );
}

/** The "no team" choice; a team's id is a uuid, so it can't clash. */
const NO_TEAM = "none";

/** The refusals about the chosen team, said beside its field. */
const TEAM_REFUSALS = new Map([
  ["team_required", "Choose a team."],
  ["not_in_team", "You aren't in that team any more. Choose another one."],
  ["team_not_found", "That team does not exist any more. Choose another one."],
]);

function Uploader({
  settings,
  teams,
  teamRequired,
}: {
  settings: UploadSettings;
  teams: TeamRef[];
  teamRequired: boolean;
}) {
  const [, navigate] = useLocation();
  const { mutate } = useSWRConfig();
  const inputId = useId();
  const helpId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const controller = useRef<AbortController | null>(null);
  const [state, setState] = useState<State>({ phase: "idle" });
  const [dragging, setDragging] = useState(false);
  const [srid, setSrid] = useState("");
  const [sridError, setSridError] = useState<string | null>(null);
  const [teamId, setTeamId] = useState(() =>
    teamRequired ? (teams.length === 1 ? (teams[0]?.id ?? "") : "") : NO_TEAM,
  );
  const [teamError, setTeamError] = useState<string | undefined>();

  // Leaving the page cancels an upload in progress.
  useEffect(() => () => controller.current?.abort(), []);

  const uploading = state.phase === "uploading";
  useEffect(() => {
    if (!uploading) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [uploading]);

  function choose(file: File | undefined) {
    if (!file || uploading) return;
    const problem = checkFile(file, settings);
    setSrid("");
    setSridError(null);
    setState(
      problem
        ? {
            phase: "idle",
            notice: { tone: "error", title: "This file cannot be uploaded", text: problem },
          }
        : { phase: "ready", file, kind: "vector" },
    );
    // Picking the same file again must fire `change` again.
    if (inputRef.current) inputRef.current.value = "";
  }

  async function start(file: File, kind: "vector" | "raster") {
    const sourceSrid = isCsv(file.name) ? parseSrid(srid) : undefined;
    if (sourceSrid === null) {
      setSridError(SRID_INVALID);
      return;
    }
    setSridError(null);
    // Also when the user has left the team since they chose it.
    const team = teams.find((item) => item.id === teamId);
    if (teamRequired && !team) {
      setTeamError("Choose a team.");
      return;
    }
    setTeamError(undefined);
    const abort = new AbortController();
    controller.current = abort;
    setState({
      phase: "uploading",
      file,
      progress: { loaded: 0, total: file.size },
      cancelling: false,
    });
    try {
      const { upload, job } = await uploadFile(file, {
        signal: abort.signal,
        ...(askKind(file) ? { kind } : {}),
        ...(team ? { teamId: team.id } : {}),
        ...(sourceSrid !== undefined ? { sourceSrid } : {}),
        onProgress: (progress) =>
          setState((current) =>
            current.phase === "uploading" && current.file === file
              ? { ...current, progress }
              : current,
          ),
      });
      controller.current = null;
      await Promise.all([
        mutate(`/api/jobs/${job.id}`, { job }, { revalidate: false }),
        mutate("/api/jobs"),
        mutate("/api/uploads"),
        mutate(`/api/uploads/${upload.id}`),
      ]);
      navigate(`/jobs/${job.id}`);
    } catch (error) {
      controller.current = null;
      if (abort.signal.aborted && isAbortError(error)) {
        setState({
          phase: "idle",
          notice: { tone: "info", text: `The upload of “${file.name}” was cancelled.` },
        });
        return;
      }
      // An SRID PostGIS does not know: keep the file and say so beside the field.
      if (error instanceof ApiError && error.code === "srid_not_found") {
        setState({ phase: "ready", file, kind });
        setSridError(error.message);
        return;
      }
      // The team went, or the user left it, meanwhile: keep the file and ask again.
      if (error instanceof ApiError && TEAM_REFUSALS.has(error.code)) {
        setState({ phase: "ready", file, kind });
        setTeamError(TEAM_REFUSALS.get(error.code));
        void mutate(SESSION_KEY);
        void mutate(TEAMS_KEY);
        return;
      }
      const text =
        error instanceof ApiError || error instanceof StorageError
          ? error.message
          : "Something went wrong. Try again.";
      setState({
        phase: "idle",
        notice: { tone: "error", title: `“${file.name}” could not be uploaded`, text },
      });
    }
  }

  function cancel() {
    if (state.phase !== "uploading") return;
    setState({ ...state, cancelling: true });
    controller.current?.abort();
  }

  function onDrop(event: DragEvent<HTMLLabelElement>) {
    event.preventDefault();
    setDragging(false);
    if (uploading) return;
    const files = event.dataTransfer.files;
    if (files.length > 1) {
      setState({ phase: "idle", notice: { tone: "error", text: "Drop one file at a time." } });
      return;
    }
    choose(files[0]);
  }

  const accepted = acceptedExtensions(settings);
  const formats = accepted.join(", ");
  const rasters = (settings.rasterExtensions?.length ?? 0) > 0;
  // A .zip is vector unless the user says it holds a raster.
  const askKind = (file: File) => rasters && extensionOf(file.name) === ".zip";

  return (
    <Card
      title="Upload a file"
      description={
        rasters
          ? "Each layer of a vector file goes into its own table. A raster is made into tiles and a Cloud-Optimized GeoTIFF. Your file stays in storage."
          : `${APP_NAME} loads each layer in the file into its own table and adds it as a layer. Your file stays in storage.`
      }
    >
      {state.phase === "uploading" ? (
        <div className="space-y-3">
          <p role="status" className="text-sm text-neutral-800">
            {state.cancelling ? "Cancelling" : "Uploading"}{" "}
            <span className="font-medium">{state.file.name}</span>
            {state.cancelling ? "…" : ` (${formatBytes(state.file.size)})`}
          </p>
          <ProgressBar
            value={state.progress.total > 0 ? state.progress.loaded / state.progress.total : null}
            label="Upload progress"
            valueText={`${formatBytes(state.progress.loaded)} of ${formatBytes(state.progress.total)}`}
          />
          <div className="flex justify-end">
            <Button onClick={cancel} busy={state.cancelling}>
              Cancel upload
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {(teamRequired || teams.length > 0) && (
            <SelectField
              label="Team"
              className="max-w-sm"
              description={
                teamRequired
                  ? "The team reads, exports and edits the new layers, and its publishers manage them."
                  : "The team reads, exports and edits the new layers, and its publishers manage them. Without one, only admins do."
              }
              value={teamId}
              placeholder="Choose a team"
              error={teamError}
              options={[
                ...(teamRequired ? [] : [{ value: NO_TEAM, label: "No team" }]),
                ...teams.map((team) => ({ value: team.id, label: team.name })),
              ]}
              onChange={(event) => {
                setTeamId(event.target.value);
                setTeamError(undefined);
              }}
            />
          )}
          <label
            htmlFor={inputId}
            onDragEnter={(event) => {
              event.preventDefault();
              setDragging(true);
            }}
            onDragOver={(event) => event.preventDefault()}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
            data-testid="drop-zone"
            className={cx(
              "flex cursor-pointer flex-col items-center gap-2 rounded-lg border-2 border-dashed p-8 text-center",
              "focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-primary-600",
              dragging
                ? "border-primary-600 bg-primary-50"
                : "border-neutral-300 hover:border-neutral-400",
            )}
          >
            <LuFileUp className="size-8 text-neutral-400" aria-hidden />
            <span className="text-sm font-medium text-neutral-900">
              Drop a file here, or <span className="link-inline">choose a file</span>
            </span>
            <span id={helpId} className="text-xs text-neutral-500">
              {formats}, up to {formatBytes(settings.maxBytes)}. A Shapefile goes in a .zip with its
              .shp, .dbf, .shx and .prj files.
            </span>
            <input
              ref={inputRef}
              id={inputId}
              type="file"
              accept={accepted.join(",")}
              aria-label="Choose a file to upload"
              aria-describedby={helpId}
              className="sr-only"
              onChange={(event) => choose(event.target.files?.[0])}
            />
          </label>
          {state.phase === "idle" && state.notice && (
            <Alert
              tone={state.notice.tone}
              {...(state.notice.title ? { title: state.notice.title } : {})}
            >
              {state.notice.text}
            </Alert>
          )}
          {state.phase === "ready" && askKind(state.file) && (
            <Fieldset className="space-y-1" legend="Vector data or a raster?">
              <RadioGroup
                value={state.kind}
                onValueChange={(kind: "vector" | "raster") => setState({ ...state, kind })}
                className="space-y-1"
              >
                {(
                  [
                    ["vector", "Vector data", "A Shapefile or other vector files."],
                    [
                      "raster",
                      "A raster",
                      "One raster with its sidecar files, e.g. .asc and .prj.",
                    ],
                  ] as const
                ).map(([kind, label, help]) => (
                  <Radio
                    key={kind}
                    value={kind}
                    label={<span className="font-medium text-neutral-900">{label}</span>}
                    description={help}
                  />
                ))}
              </RadioGroup>
            </Fieldset>
          )}
          {state.phase === "ready" && isCsv(state.file.name) && (
            <CsvOptions
              value={srid}
              error={sridError}
              onChange={(value) => {
                setSrid(value);
                setSridError(null);
              }}
            />
          )}
          {state.phase === "ready" && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-neutral-200 p-3">
              <p className="min-w-0 text-sm">
                <span className="font-medium break-all text-neutral-900">{state.file.name}</span>{" "}
                <span className="text-neutral-500">{formatBytes(state.file.size)}</span>
              </p>
              <div className="flex gap-2">
                <Button onClick={() => setState({ phase: "idle" })}>Remove</Button>
                <Button variant="primary" onClick={() => start(state.file, state.kind)}>
                  Upload
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
