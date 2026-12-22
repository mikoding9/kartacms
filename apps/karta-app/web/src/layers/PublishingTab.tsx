/**
 * Layer detail › Publishing (/layers/:id/publishing): the layer's mode, the maximum
 * age of cached tiles, the tile cache with its size and "Empty the cache" (D-074 to
 * D-076), and publishing: builds of a PMTiles file, the current one and its history
 * (D-077 to D-081).
 */
import { type FormEvent, useEffect, useRef, useState } from "react";
import { LuCheck, LuHammer, LuTrash2, LuX } from "react-icons/lu";
import { useSWRConfig } from "swr";
import { Link } from "wouter";
import {
  deletedText,
  formatDateTime,
  isJobActive,
  JobProgress,
  JobStatusBadge,
  POLL_MS,
  usePolledSWR,
  zoomRange,
} from "../activity/shared.tsx";
import { ApiError, api } from "../api/client.ts";
import type {
  Build,
  Job,
  Layer,
  LayerBuilds,
  LayerCacheStats,
  LayerMode,
  LayerUpdate,
  RowRuleDrop,
} from "../api/types.ts";
import { APP_NAME } from "../brand/name.ts";
import { useRowRulesConfirm } from "../permissions/RowRulesDialog.tsx";
import {
  Alert,
  Badge,
  Button,
  ConfirmDialog,
  CopyField,
  Spinner,
  TextField,
} from "../ui/index.tsx";
import { formatBytes } from "../uploads/uploadFile.ts";
import { Card, cx, SelectField, useStoreLayer } from "./shared.tsx";

const toMessage = (error: unknown) =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

export const MIN_MAX_AGE = 60;
export const MAX_MAX_AGE = 30 * 86400;
export const DEFAULT_MAX_AGE = 3600;

export const MAX_AGE_PRESETS: { seconds: number; label: string }[] = [
  { seconds: 300, label: "5 minutes" },
  { seconds: 3600, label: "1 hour" },
  { seconds: 21600, label: "6 hours" },
  { seconds: 86400, label: "1 day" },
  { seconds: 604800, label: "7 days" },
];

export type AgeUnit = "minutes" | "hours" | "days";
const UNIT_SECONDS: Record<AgeUnit, number> = { minutes: 60, hours: 3600, days: 86400 };
const UNIT_OPTIONS = [
  { value: "minutes", label: "minutes" },
  { value: "hours", label: "hours" },
  { value: "days", label: "days" },
];

const AGE_RANGE_ERROR = "Enter a maximum age from 1 minute to 30 days.";

/** Only vector layers from a table or an upload can be cached (D-074). */
export function isCacheable(layer: Pick<Layer, "kind" | "sourceType">): boolean {
  return (
    layer.kind === "vector" &&
    (layer.sourceType === "postgis_table" || layer.sourceType === "upload")
  );
}

/** Publishable layers are the cacheable ones: vector, from a table or an upload (D-077). */
export const isPublishable = isCacheable;

function notAvailableReason(layer: Pick<Layer, "kind" | "sourceType">): string {
  if (layer.kind === "raster") return "Raster layers get their own modes in a later version.";
  if (layer.sourceType === "remote") return "Remote layers get their own modes in a later version.";
  return "Not available for this layer.";
}

/** The highest zoom a build may go to: the layer's, at most 16 (D-078). */
export function maxZoomCap(layer: Pick<Layer, "maxZoom">): number {
  return Math.min(layer.maxZoom, 16);
}

/** The build's maximum zoom to start from: the current build's, else the layer's capped at 14. */
export function defaultMaxZoom(
  layer: Pick<Layer, "minZoom" | "maxZoom">,
  current: Pick<Build, "maxZoom"> | null,
): number {
  const wanted = current?.maxZoom ?? Math.min(layer.maxZoom, 14);
  return Math.max(layer.minZoom, Math.min(wanted, maxZoomCap(layer)));
}

/** The maximum-age control's state: a preset's seconds as text, or "custom". */
export interface AgeChoice {
  choice: string;
  amount: string;
  unit: AgeUnit;
}

/** The control's starting state for a stored maximum age (null: the 1 hour default). */
export function ageChoiceFor(seconds: number | null): AgeChoice {
  const value = seconds ?? DEFAULT_MAX_AGE;
  if (MAX_AGE_PRESETS.some((preset) => preset.seconds === value)) {
    return { choice: String(value), amount: "1", unit: "hours" };
  }
  const unit: AgeUnit = value % 86400 === 0 ? "days" : value % 3600 === 0 ? "hours" : "minutes";
  return { choice: "custom", amount: String(value / UNIT_SECONDS[unit]), unit };
}

/** The chosen maximum age in seconds, or why it is not valid. */
export function ageSeconds(age: AgeChoice): { seconds: number } | { error: string } {
  if (age.choice !== "custom") return { seconds: Number(age.choice) };
  const text = age.amount.trim();
  if (text === "") return { error: "Enter a number." };
  const amount = Number(text);
  if (!Number.isFinite(amount) || amount <= 0) return { error: "Enter a number greater than 0." };
  const seconds = Math.round(amount * UNIT_SECONDS[age.unit]);
  if (seconds < MIN_MAX_AGE || seconds > MAX_MAX_AGE) return { error: AGE_RANGE_ERROR };
  return { seconds };
}

/** 3600 → "1 hour", 5400 → "90 minutes", 90 → "90 seconds". */
export function formatDuration(seconds: number): string {
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  if (seconds % 86400 === 0) return plural(seconds / 86400, "day");
  if (seconds % 3600 === 0) return plural(seconds / 3600, "hour");
  if (seconds % 60 === 0) return plural(seconds / 60, "minute");
  return plural(seconds, "second");
}

/** "3 minutes ago", "yesterday", in the browser's language. */
export function formatRelative(iso: string, now = Date.now()): string {
  const time = new Date(iso).getTime();
  if (Number.isNaN(time)) return iso;
  const diff = Math.round((time - now) / 1000);
  const abs = Math.abs(diff);
  const format = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  if (abs < 60) return format.format(diff, "second");
  if (abs < 3600) return format.format(Math.round(diff / 60), "minute");
  if (abs < 86400) return format.format(Math.round(diff / 3600), "hour");
  if (abs < 30 * 86400) return format.format(Math.round(diff / 86400), "day");
  return formatDateTime(iso);
}

export function RelativeTime({ iso }: { iso: string | null }) {
  if (!iso) return <span>—</span>;
  return (
    <time dateTime={iso} title={formatDateTime(iso)}>
      {formatRelative(iso)}
    </time>
  );
}

const cacheKey = (layerId: string) => `/api/layers/${layerId}/cache`;
export const buildsKey = (layerId: string) => `/api/layers/${layerId}/builds`;

const isBuilding = (data: LayerBuilds | undefined) =>
  data?.activeJob != null && isJobActive(data.activeJob);

export function PublishingTab({ layer, isAdmin }: { layer: Layer; isAdmin: boolean }) {
  const { mutate } = useSWRConfig();
  // The cache statistics and builds are for admins only; others see the mode and maximum age.
  const stats = usePolledSWR<{ cache: LayerCacheStats }>(
    isAdmin ? cacheKey(layer.id) : null,
    (data) => (data?.cache.lastPurge && isJobActive(data.cache.lastPurge) ? POLL_MS : 0),
  );
  const publishable = isPublishable(layer);
  const builds = usePolledSWR<LayerBuilds>(
    isAdmin && publishable ? buildsKey(layer.id) : null,
    (data) => (isBuilding(data) ? POLL_MS : 0),
  );
  // The chosen mode, shared with the publish section: choosing Published shows it.
  const [mode, setMode] = useState<LayerMode>(layer.mode);
  useEffect(() => setMode(layer.mode), [layer.mode]);

  // When a build stops running, the layer may have become published: reload it.
  const runningJobId = isBuilding(builds.data) ? (builds.data?.activeJob?.id ?? null) : null;
  const lastRunning = useRef<string | null>(null);
  useEffect(() => {
    if (lastRunning.current !== null && lastRunning.current !== runningJobId) {
      void mutate(`/api/layers/${layer.id}`);
      void mutate("/api/layers");
      void mutate(cacheKey(layer.id));
    }
    lastRunning.current = runningJobId;
  }, [runningJobId, layer.id, mutate]);

  const showCache = isAdmin && (layer.mode === "cached" || (stats.data?.cache.tiles ?? 0) > 0);
  const showPublish =
    isAdmin &&
    publishable &&
    (mode === "published" || layer.mode === "published" || isBuilding(builds.data));
  const showHistory = isAdmin && (builds.data?.builds.length ?? 0) > 0;
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <ModeSection layer={layer} isAdmin={isAdmin} mode={mode} setMode={setMode} />
      {showPublish && (
        <PublishSection
          layer={layer}
          data={builds.data}
          error={builds.error}
          loading={builds.isLoading}
        />
      )}
      {showCache && (
        <CacheSection
          layer={layer}
          stats={stats.data?.cache}
          error={stats.error}
          loading={stats.isLoading}
        />
      )}
      {showHistory && builds.data && <HistorySection data={builds.data} />}
    </div>
  );
}

const MODE_HELP: Record<LayerMode, string> = {
  live: "Every tile is drawn from the table when requested. Edits show at once.",
  cached:
    "Tiles are kept after they are first drawn and redrawn after the maximum age. Refresh the layer to redraw them at once.",
  published: "Tiles come from a file built from the data. Edits show after a rebuild.",
};

function ModeSection({
  layer,
  isAdmin,
  mode,
  setMode,
}: {
  layer: Layer;
  isAdmin: boolean;
  mode: LayerMode;
  setMode: (mode: LayerMode) => void;
}) {
  const storeLayer = useStoreLayer();
  const { mutate } = useSWRConfig();
  const [age, setAge] = useState<AgeChoice>(() => ageChoiceFor(layer.cacheMaxAgeSeconds));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ageError, setAgeError] = useState<string | undefined>();
  const [saved, setSaved] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  // Switching to cached removes row rules (D-086): ask first.
  const rowRules = useRowRulesConfirm(layer.id, "cached");

  const available = isCacheable(layer);
  const parsed = ageSeconds(age);
  const seconds = "seconds" in parsed ? parsed.seconds : null;
  // Published is reached by publishing, never by Save (D-078).
  const modeChanged = mode !== layer.mode && mode !== "published";
  const ageChanged = mode === "cached" && seconds !== layer.cacheMaxAgeSeconds;
  const dirty = modeChanged || ageChanged;
  const leavingCache = layer.mode === "cached" && mode !== "cached";
  const leavingPublished = layer.mode === "published" && mode !== "published";
  const choosingPublished = layer.mode !== "published" && mode === "published";

  const options: { value: LayerMode; label: string; disabledReason?: string }[] = [
    { value: "live", label: "Live" },
    {
      value: "cached",
      label: "Cached",
      ...(available ? {} : { disabledReason: notAvailableReason(layer) }),
    },
    {
      value: "published",
      label: "Published",
      ...(available ? {} : { disabledReason: notAvailableReason(layer) }),
    },
  ];

  function edit(next: () => void) {
    setSaved(false);
    setError(null);
    setAgeError(undefined);
    next();
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!dirty || busy) return;
    if (mode === "cached" && seconds === null) {
      setAgeError("error" in parsed ? parsed.error : AGE_RANGE_ERROR);
      return;
    }
    // Leaving published stops serving the file: ask first.
    if (leavingPublished) {
      setError(null);
      setConfirmLeave(true);
      return;
    }
    if (modeChanged && mode === "cached") {
      setError(null);
      if (await rowRules.ask(save)) return;
    }
    await save();
  }

  async function save(drop: RowRuleDrop = {}) {
    const update: LayerUpdate = { ...drop };
    if (modeChanged) update.mode = mode;
    if (mode === "cached") {
      if (seconds === null) {
        setAgeError("error" in parsed ? parsed.error : AGE_RANGE_ERROR);
        return;
      }
      update.cacheMaxAgeSeconds = seconds;
    }
    setBusy(true);
    setError(null);
    setAgeError(undefined);
    try {
      const result = await api<{ layer: Layer }>(`/api/layers/${layer.id}`, {
        method: "PATCH",
        body: update,
      });
      await storeLayer(result.layer);
      setMode(result.layer.mode);
      setAge(ageChoiceFor(result.layer.cacheMaxAgeSeconds));
      setSaved(true);
      setConfirmLeave(false);
      // Leaving cached mode enqueues a purge: show it in the cache section. Leaving
      // published replaces the current build: show it in the history.
      void mutate(cacheKey(layer.id));
      void mutate(buildsKey(layer.id));
    } catch (caught) {
      setConfirmLeave(false);
      if (rowRules.intercept(caught, save)) return;
      if (caught instanceof ApiError && caught.code === "invalid_cache_max_age") {
        setAgeError(AGE_RANGE_ERROR);
      } else if (caught instanceof ApiError && caught.code === "mode_not_supported") {
        setError(
          "This layer cannot be cached. Only vector layers from a table or an uploaded file can.",
        );
      } else if (caught instanceof ApiError && caught.code === "use_publish") {
        setError("Use Publish to publish this layer.");
      } else {
        setError(toMessage(caught));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Mode" description="How tiles of this layer are made.">
      <form className="space-y-4" onSubmit={(event) => void submit(event)} noValidate>
        <fieldset disabled={!isAdmin || busy} aria-busy={busy || undefined}>
          <legend className="sr-only">Mode</legend>
          <div className="space-y-2">
            {options.map((option) => {
              const disabled = !isAdmin || busy || option.disabledReason !== undefined;
              const helpId = `mode-${option.value}-${layer.id}-help`;
              return (
                <label
                  key={option.value}
                  className={cx(
                    "flex items-start gap-3 rounded-md border p-3",
                    mode === option.value
                      ? "border-primary-600 bg-primary-50/50"
                      : "border-neutral-200",
                    disabled ? "cursor-not-allowed" : "cursor-pointer",
                    option.disabledReason !== undefined && "opacity-60",
                  )}
                >
                  <input
                    type="radio"
                    name={`mode-${layer.id}`}
                    value={option.value}
                    checked={mode === option.value}
                    disabled={option.disabledReason !== undefined}
                    aria-describedby={helpId}
                    onChange={() => edit(() => setMode(option.value))}
                    className="mt-0.5 accent-primary-600"
                  />
                  <span>
                    <span className="block text-sm font-medium text-neutral-900">
                      {option.label}
                    </span>
                    <span id={helpId} className="block text-xs text-neutral-600">
                      {option.disabledReason ?? MODE_HELP[option.value]}
                    </span>
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>
        {mode === "cached" && (
          <MaxAgeField
            age={age}
            error={ageError}
            disabled={!isAdmin || busy}
            onChange={(next) => edit(() => setAge(next))}
          />
        )}
        {isAdmin && leavingCache && mode === "live" && (
          <Alert tone="info">
            When you save, the layer is served live and its cached tiles are removed.
          </Alert>
        )}
        {isAdmin && choosingPublished && (
          <Alert tone="info">
            Publish the layer to switch it. It is served as now until the build is done.
          </Alert>
        )}
        {error && <Alert>{error}</Alert>}
        {saved && (
          <p role="status" className="flex items-center gap-1 text-sm text-green-700">
            <LuCheck className="size-4" aria-hidden /> Saved
          </p>
        )}
        {isAdmin && (
          <div className="flex justify-end">
            <Button type="submit" variant="primary" busy={busy} disabled={!dirty}>
              Save
            </Button>
          </div>
        )}
      </form>
      <ConfirmDialog
        open={confirmLeave}
        onOpenChange={(open) => !busy && setConfirmLeave(open)}
        title={`Switch to ${mode === "cached" ? "Cached" : "Live"}?`}
        confirmLabel={`Switch to ${mode === "cached" ? "Cached" : "Live"}`}
        busy={busy}
        onConfirm={() => void save()}
      >
        <p>
          The layer stops serving the published file. The file is deleted after the grace period.
        </p>
      </ConfirmDialog>
      {rowRules.dialog}
    </Card>
  );
}

function MaxAgeField({
  age,
  error,
  disabled,
  onChange,
}: {
  age: AgeChoice;
  error: string | undefined;
  disabled: boolean;
  onChange: (age: AgeChoice) => void;
}) {
  const custom = age.choice === "custom";
  return (
    <div className="space-y-3">
      <SelectField
        label="Maximum age"
        description={`Edits made outside ${APP_NAME} show within this time.`}
        value={age.choice}
        disabled={disabled}
        error={custom ? undefined : error}
        options={[
          ...MAX_AGE_PRESETS.map((preset) => ({
            value: String(preset.seconds),
            label: preset.seconds === DEFAULT_MAX_AGE ? `${preset.label} (default)` : preset.label,
          })),
          { value: "custom", label: "Custom" },
        ]}
        onChange={(event) => onChange({ ...age, choice: event.target.value })}
      />
      {custom && (
        <div className="grid grid-cols-2 gap-3">
          <TextField
            label="Custom maximum age"
            type="number"
            min={1}
            step="any"
            inputMode="decimal"
            value={age.amount}
            disabled={disabled}
            error={error}
            onChange={(event) => onChange({ ...age, amount: event.target.value })}
          />
          <SelectField
            label="Unit"
            value={age.unit}
            disabled={disabled}
            options={UNIT_OPTIONS}
            onChange={(event) => onChange({ ...age, unit: event.target.value as AgeUnit })}
          />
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

function CacheSection({
  layer,
  stats,
  error,
  loading,
}: {
  layer: Layer;
  stats: LayerCacheStats | undefined;
  error: ApiError | undefined;
  loading: boolean;
}) {
  const { mutate } = useSWRConfig();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [emptyError, setEmptyError] = useState<string | null>(null);

  async function empty() {
    setBusy(true);
    setEmptyError(null);
    try {
      const result = await api<{ job: Job }>(cacheKey(layer.id), { method: "DELETE" });
      // The queued job starts the 2 s polling until it is done.
      await mutate(
        cacheKey(layer.id),
        (current: { cache: LayerCacheStats } | undefined) =>
          current ? { cache: { ...current.cache, lastPurge: result.job } } : current,
        { revalidate: false },
      );
      setConfirm(false);
    } catch (caught) {
      setEmptyError(toMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  const purge = stats?.lastPurge ?? null;
  const purging = purge !== null && isJobActive(purge);

  return (
    <Card
      title="Cache"
      description={
        layer.mode === "cached" && layer.cacheMaxAgeSeconds
          ? `Tiles drawn so far. Each is redrawn after ${formatDuration(layer.cacheMaxAgeSeconds)}.`
          : "Tiles left from when the layer was cached. They are removed soon."
      }
      actions={
        <Button
          variant="secondary"
          disabled={!stats || stats.tiles === 0}
          onClick={() => {
            setEmptyError(null);
            setConfirm(true);
          }}
        >
          <LuTrash2 className="size-4" aria-hidden />
          Empty the cache
        </Button>
      }
    >
      {loading && !stats ? (
        <div className="flex justify-center py-4">
          <Spinner label="Loading cache statistics" />
        </div>
      ) : !stats ? (
        <Alert title="The cache statistics could not be loaded">
          {error?.message ?? "No data received."}
        </Alert>
      ) : (
        <dl className="divide-y divide-neutral-100 text-sm">
          <Row label="Tiles">{stats.tiles.toLocaleString()}</Row>
          <Row label="Current tiles">
            <span title="At the current revision and within the maximum age.">
              {stats.currentTiles.toLocaleString()}
            </span>
          </Row>
          <Row label="Size">{formatBytes(stats.bytes)}</Row>
          <Row label="Oldest">
            <RelativeTime iso={stats.oldest} />
          </Row>
          <Row label="Newest">
            <RelativeTime iso={stats.newest} />
          </Row>
          <Row label="Last purge">
            {purge ? (
              <span className="flex flex-wrap items-center gap-2">
                <JobStatusBadge status={purge.status} />
                <RelativeTime iso={purge.finishedAt ?? purge.createdAt} />
                {purge.status === "succeeded" && typeof purge.result?.deleted === "number" && (
                  <span className="text-neutral-600">{deletedText(purge.result.deleted)}</span>
                )}
                <Link href={`/activity/jobs/${purge.id}`} className="text-link hover:underline">
                  Open the job
                </Link>
              </span>
            ) : (
              "None yet"
            )}
          </Row>
        </dl>
      )}
      {purging && (
        <p className="mt-3 flex items-center gap-2 text-xs text-neutral-500">
          <Spinner className="size-3.5 text-neutral-500" /> Removing tiles…
        </p>
      )}
      <ConfirmDialog
        open={confirm}
        onOpenChange={(open) => !busy && setConfirm(open)}
        title="Empty the cache?"
        confirmLabel="Empty the cache"
        busy={busy}
        onConfirm={empty}
      >
        <p>This only frees space. Tiles are drawn again when they are next requested.</p>
        {emptyError && (
          <div className="mt-3">
            <Alert>{emptyError}</Alert>
          </div>
        )}
      </ConfirmDialog>
    </Card>
  );
}

/** The public address of a layer's published file (D-080): a redirect to a signed URL. */
export function buildFileUrl(slug: string, origin = window.location.origin): string {
  return `${origin}/pub/layers/${slug}/build.pmtiles`;
}

function PublishSection({
  layer,
  data,
  error,
  loading,
}: {
  layer: Layer;
  data: LayerBuilds | undefined;
  error: ApiError | undefined;
  loading: boolean;
}) {
  const { mutate } = useSWRConfig();
  const current = data?.builds.find((build) => build.id === data.currentBuildId) ?? null;
  const cap = maxZoomCap(layer);
  // null until chosen: the default follows the current build once the builds load.
  const [maxZoom, setMaxZoom] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [zoomError, setZoomError] = useState<string | undefined>();
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);

  const chosen = maxZoom ?? String(defaultMaxZoom(layer, current));
  const zoomOptions: { value: string; label: string }[] = [];
  for (let zoom = layer.minZoom; zoom <= cap; zoom += 1) {
    zoomOptions.push({ value: String(zoom), label: String(zoom) });
  }
  const job = data?.activeJob ?? null;
  const building = job !== null && isJobActive(job);
  const zoomRangeError = `Choose a maximum zoom from ${layer.minZoom} to ${cap}.`;
  // Publishing removes row rules (D-086): ask first.
  const rowRules = useRowRulesConfirm(layer.id, "publish");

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

  async function startPublish() {
    setPublishError(null);
    setZoomError(undefined);
    if (await rowRules.ask(publish)) return;
    await publish();
  }

  async function publish(drop: RowRuleDrop = {}) {
    setBusy(true);
    setPublishError(null);
    setZoomError(undefined);
    try {
      const result = await api<{ job: Job }>(`/api/layers/${layer.id}/publish`, {
        method: "POST",
        body: { maxZoom: Number(chosen), ...drop },
      });
      // The queued job starts the 2 s polling until it is done.
      await storeJob(result.job);
    } catch (caught) {
      if (rowRules.intercept(caught, publish)) return;
      if (caught instanceof ApiError && caught.code === "invalid_max_zoom") {
        setZoomError(zoomRangeError);
      } else if (caught instanceof ApiError && caught.code === "mode_not_supported") {
        setPublishError(
          "This layer cannot be published. Only vector layers from a table or an uploaded file can.",
        );
      } else {
        setPublishError(toMessage(caught));
      }
    } finally {
      setBusy(false);
    }
  }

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
    <Card
      title="Publish"
      description="Builds the layer's tiles into one PMTiles file, served until the next build."
    >
      {loading && !data ? (
        <div className="flex justify-center py-4">
          <Spinner label="Loading builds" />
        </div>
      ) : !data ? (
        <Alert title="The builds could not be loaded">
          {error?.message ?? "No data received."}
        </Alert>
      ) : (
        <div className="space-y-5">
          <div className="space-y-3">
            <SelectField
              label="Maximum zoom"
              description="Maps zoom in past it by enlarging the last tiles."
              value={chosen}
              disabled={busy}
              error={zoomError}
              options={zoomOptions}
              onChange={(event) => {
                setZoomError(undefined);
                setMaxZoom(event.target.value);
              }}
            />
            {publishError && <Alert>{publishError}</Alert>}
            <div className="flex justify-end">
              <Button
                variant="primary"
                busy={busy}
                disabled={building}
                onClick={() => void startPublish()}
              >
                {!busy && <LuHammer className="size-4" aria-hidden />}
                {current ? "Rebuild" : "Publish"}
              </Button>
            </div>
          </div>

          {job && (
            <div className="space-y-2 border-t border-neutral-100 pt-4">
              <h3 className="text-sm font-medium text-neutral-900">
                {building ? "Building" : "Last build"}
              </h3>
              <div className="flex flex-wrap items-center gap-3 text-sm">
                <JobStatusBadge status={job.status} />
                <JobProgress job={job} />
                <Link href={`/activity/jobs/${job.id}`} className="text-link hover:underline">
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
                    Cancel build
                  </Button>
                )}
              </div>
              {job.status === "failed" && (
                <Alert title="The build failed">
                  <p className="break-words whitespace-pre-wrap">
                    {job.error ?? "No error was recorded."}
                  </p>
                </Alert>
              )}
              {job.status === "cancelled" && (
                <p className="text-sm text-neutral-600">
                  The build was cancelled. The layer is served as before.
                </p>
              )}
            </div>
          )}

          {current && (
            <div className="space-y-3 border-t border-neutral-100 pt-4">
              <h3 className="text-sm font-medium text-neutral-900">Current build</h3>
              <dl className="divide-y divide-neutral-100 text-sm">
                <Row label="Size">{formatBytes(current.size)}</Row>
                <Row label="Zooms">{zoomRange(current.minZoom, current.maxZoom)}</Row>
                <Row label="Built">
                  <RelativeTime iso={current.createdAt} />
                </Row>
              </dl>
              <CopyField
                label="File address"
                value={buildFileUrl(layer.slug)}
                description="For clients that read PMTiles files. Private layers need a tile token or key."
              />
            </div>
          )}
        </div>
      )}
      <ConfirmDialog
        open={confirmCancel}
        onOpenChange={(open) => !cancelling && setConfirmCancel(open)}
        title="Cancel this build?"
        confirmLabel="Cancel build"
        cancelLabel="Keep building"
        tone="danger"
        busy={cancelling}
        onConfirm={cancel}
      >
        <p>The build stops. The layer is served as before.</p>
        {cancelError && (
          <div className="mt-3">
            <Alert>{cancelError}</Alert>
          </div>
        )}
      </ConfirmDialog>
      {rowRules.dialog}
    </Card>
  );
}

export function HistorySection({ data }: { data: LayerBuilds }) {
  const TH = "px-3 py-2";
  return (
    <Card title="Build history" className="lg:col-span-2">
      <div className="overflow-x-auto rounded-md border border-neutral-200">
        <table className="w-full text-left text-sm">
          <caption className="sr-only">Build history</caption>
          <thead className="border-b border-neutral-200 bg-neutral-50 text-xs font-medium tracking-wide text-neutral-600 uppercase">
            <tr>
              <th scope="col" className={TH}>
                Built
              </th>
              <th scope="col" className={TH}>
                Size
              </th>
              <th scope="col" className={TH}>
                Zooms
              </th>
              <th scope="col" className={TH}>
                Status
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-neutral-100">
            {data.builds.map((build) => (
              <tr key={build.id}>
                <td className="px-3 py-2 whitespace-nowrap">
                  {build.jobId ? (
                    <Link
                      href={`/activity/jobs/${build.jobId}`}
                      className="text-link hover:underline"
                    >
                      <RelativeTime iso={build.createdAt} />
                    </Link>
                  ) : (
                    <RelativeTime iso={build.createdAt} />
                  )}
                </td>
                <td className="px-3 py-2 text-neutral-700">
                  {build.tilesSize != null
                    ? `COG ${formatBytes(build.size)}, tiles ${formatBytes(build.tilesSize)}`
                    : formatBytes(build.size)}
                </td>
                <td className="px-3 py-2 text-neutral-700">
                  {zoomRange(build.minZoom, build.maxZoom)}
                </td>
                <td className="px-3 py-2">
                  {build.id === data.currentBuildId ? (
                    <Badge tone="green">Current</Badge>
                  ) : (
                    <span className="text-neutral-600">
                      Replaced
                      {build.supersededAt && (
                        <>
                          {" "}
                          <RelativeTime iso={build.supersededAt} />
                        </>
                      )}
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
