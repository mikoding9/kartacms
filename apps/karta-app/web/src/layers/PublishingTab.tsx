/**
 * Layer detail › Publishing (/layers/:id/publishing): the layer's mode, the maximum
 * age of cached tiles, and the tile cache with its size and "Empty the cache"
 * (D-074 to D-076).
 */
import { type FormEvent, useState } from "react";
import { LuCheck, LuTrash2 } from "react-icons/lu";
import { useSWRConfig } from "swr";
import { Link } from "wouter";
import {
  deletedText,
  formatDateTime,
  isJobActive,
  JobStatusBadge,
  POLL_MS,
  usePolledSWR,
} from "../activity/shared.tsx";
import { ApiError, api } from "../api/client.ts";
import type { Job, Layer, LayerCacheStats, LayerMode, LayerUpdate } from "../api/types.ts";
import { Alert, Button, ConfirmDialog, Spinner, TextField } from "../ui/index.tsx";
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

function notCacheableReason(layer: Pick<Layer, "kind" | "sourceType">): string {
  if (layer.kind === "raster") return "Raster layers get their own modes in a later version.";
  if (layer.sourceType === "remote") return "Remote layers get their own modes in a later version.";
  return "This layer cannot be cached.";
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

function RelativeTime({ iso }: { iso: string | null }) {
  if (!iso) return <span>—</span>;
  return (
    <time dateTime={iso} title={formatDateTime(iso)}>
      {formatRelative(iso)}
    </time>
  );
}

const cacheKey = (layerId: string) => `/api/layers/${layerId}/cache`;

export function PublishingTab({ layer, isAdmin }: { layer: Layer; isAdmin: boolean }) {
  // The cache statistics are for admins only; others see the mode and maximum age.
  const stats = usePolledSWR<{ cache: LayerCacheStats }>(
    isAdmin ? cacheKey(layer.id) : null,
    (data) => (data?.cache.lastPurge && isJobActive(data.cache.lastPurge) ? POLL_MS : 0),
  );
  const showCache = isAdmin && (layer.mode === "cached" || (stats.data?.cache.tiles ?? 0) > 0);
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <ModeSection layer={layer} isAdmin={isAdmin} />
      {showCache && (
        <CacheSection
          layer={layer}
          stats={stats.data?.cache}
          error={stats.error}
          loading={stats.isLoading}
        />
      )}
    </div>
  );
}

const MODE_HELP: Record<LayerMode, string> = {
  live: "Every tile is drawn from the table when requested. Edits show at once.",
  cached:
    "Tiles are kept after they are first drawn and redrawn after the maximum age. Refresh the layer to redraw them at once.",
  published: "Tiles are built ahead of time into one file.",
};

function ModeSection({ layer, isAdmin }: { layer: Layer; isAdmin: boolean }) {
  const storeLayer = useStoreLayer();
  const { mutate } = useSWRConfig();
  const [mode, setMode] = useState<LayerMode>(layer.mode);
  const [age, setAge] = useState<AgeChoice>(() => ageChoiceFor(layer.cacheMaxAgeSeconds));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ageError, setAgeError] = useState<string | undefined>();
  const [saved, setSaved] = useState(false);

  const cacheable = isCacheable(layer);
  const parsed = ageSeconds(age);
  const seconds = "seconds" in parsed ? parsed.seconds : null;
  const modeChanged = mode !== layer.mode;
  const ageChanged = mode === "cached" && seconds !== layer.cacheMaxAgeSeconds;
  const dirty = modeChanged || ageChanged;
  const leavingCache = layer.mode === "cached" && mode !== "cached";

  const options: { value: LayerMode; label: string; disabledReason?: string }[] = [
    { value: "live", label: "Live" },
    {
      value: "cached",
      label: "Cached",
      ...(cacheable ? {} : { disabledReason: notCacheableReason(layer) }),
    },
    { value: "published", label: "Published", disabledReason: "Coming in a later version." },
  ];

  function edit(next: () => void) {
    setSaved(false);
    setError(null);
    setAgeError(undefined);
    next();
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!dirty) return;
    const update: LayerUpdate = {};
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
      // Leaving cached mode enqueues a purge: show it in the cache section.
      void mutate(cacheKey(layer.id));
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === "invalid_cache_max_age") {
        setAgeError(AGE_RANGE_ERROR);
      } else if (caught instanceof ApiError && caught.code === "mode_not_supported") {
        setError(
          "This layer cannot be cached. Only vector layers from a table or an uploaded file can.",
        );
      } else if (caught instanceof ApiError && caught.code === "mode_not_available") {
        setError("This mode is not available yet.");
      } else {
        setError(toMessage(caught));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Mode" description="How tiles of this layer are made.">
      <form className="space-y-4" onSubmit={save} noValidate>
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
                    mode === option.value ? "border-blue-600 bg-blue-50/50" : "border-gray-200",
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
                    className="mt-0.5 accent-blue-600"
                  />
                  <span>
                    <span className="block text-sm font-medium text-gray-900">{option.label}</span>
                    <span id={helpId} className="block text-xs text-gray-600">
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
        {isAdmin && leavingCache && (
          <Alert tone="info">
            When you save, the layer is served live and its cached tiles are removed.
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
        description="Edits made outside kartaCMS show within this time."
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
      <dt className="text-gray-500">{label}</dt>
      <dd className="col-span-2 text-gray-900">{children}</dd>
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
        <dl className="divide-y divide-gray-100 text-sm">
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
                  <span className="text-gray-600">{deletedText(purge.result.deleted)}</span>
                )}
                <Link href={`/activity/jobs/${purge.id}`} className="text-blue-600 hover:underline">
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
        <p className="mt-3 flex items-center gap-2 text-xs text-gray-500">
          <Spinner className="size-3.5 text-gray-500" /> Removing tiles…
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
