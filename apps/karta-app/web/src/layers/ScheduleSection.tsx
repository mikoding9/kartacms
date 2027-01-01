/**
 * Layer detail › Overview › Keep up to date (D-176), for whoever manages the
 * layer: an uploaded layer reloads from a web address on a schedule, or when
 * someone presses Reload now; a registered table is refreshed where it is.
 * A header's value is write-only: the panel only knows whether one is stored.
 */
import { type ReactNode, useEffect, useRef, useState } from "react";
import { LuCalendarClock, LuPencil, LuPower, LuRefreshCw, LuTrash2 } from "react-icons/lu";
import useSWR from "swr";
import { Link } from "wouter";
import { formatDateTime, LOOSE_POLL_MS, POLL_MS } from "../activity/shared.tsx";
import { ApiError, api } from "../api/client.ts";
import type { Layer, LayerSchedule } from "../api/types.ts";
import { filesText } from "../attachments/files.ts";
import { APP_NAME } from "../brand/name.ts";
import { isJobFinished, useJobEvents, useJobEventsLive } from "../notifications/events.ts";
import {
  ActionsMenu,
  Alert,
  Badge,
  Button,
  ConfirmDialog,
  FormDialog,
  Spinner,
  TextField,
} from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { canHaveAttachments, useAttachmentSummary } from "./attachmentSummary.ts";
import { layerMessage } from "./messages.ts";
import { formatRelative } from "./PublishingTab.tsx";
import {
  enabledAfterSave,
  formFor,
  formTime,
  keepsHeader,
  localTimeText,
  type ScheduleErrors,
  type ScheduleForm,
  scheduleInput,
  scheduleKey,
  scheduleText,
  shownAddress,
  storedInput,
  WEEKDAYS,
} from "./schedule.ts";
import { Card, NumberTextField, SelectField, useReloadLayerData } from "./shared.tsx";

type Answer = { schedule: LayerSchedule | null };

/** How often a schedule that isn't running is read again, to show a run that began by itself. */
const IDLE_POLL_MS = 60_000;

/** The words that differ between a file from an address and a table refreshed where it is. */
export const WORDS = {
  upload: {
    title: "Keep up to date",
    description: "Reload the data from a web address, on a schedule or when you ask.",
    none: "This layer's data changes only when someone replaces it.",
    run: "Reload now",
    started: "Reload started.",
    dropped: "The reload that was waiting to start won't run.",
    ok: "Reloaded",
    never: "Not yet",
    unchanged: "Nothing new at the address",
  },
  table: {
    title: "Refresh on a schedule",
    description: `Read the table again at set times, for data that changes outside ${APP_NAME}.`,
    none: "This layer is refreshed only when someone presses Refresh.",
    run: "Refresh now",
    started: "Refresh started.",
    dropped: "The refresh that was waiting to start won't run.",
    ok: "Refreshed",
    never: "Not yet",
    unchanged: "Nothing changed",
  },
  // A layer made from other layers (D-253): MadeFromSection shows it.
  made: {
    title: "Set times",
    description: "Make the layer again at set times.",
    none: "",
    run: "Run now",
    started: "The layer is being made again. It keeps its data until that is done.",
    dropped: "The run that was waiting to start won't start.",
    ok: "Made again",
    never: "Not made again yet",
    unchanged: "Nothing changed",
  },
} as const;
type Words = (typeof WORDS)[keyof typeof WORDS];

const wordsFor = (layer: Pick<Layer, "sourceType" | "hasRecipe">): Words =>
  layer.hasRecipe ? WORDS.made : layer.sourceType === "upload" ? WORDS.upload : WORDS.table;

/** The layer's schedule, kept fresh while it runs, and turning it on and off. */
export function useSchedule(layer: Layer) {
  const key = scheduleKey(layer.id);
  const [pollMs, setPollMs] = useState(0);
  // Polled even while job events come: a download, or a run that finds nothing new, has
  // no job and so no event. Once the run has its job, that job's end is waited for (D-276).
  const { data, error, isLoading, mutate } = useSWR<Answer, ApiError>(key, {
    refreshInterval: pollMs,
  });
  const reloadLayer = useReloadLayerData(layer);
  const [busy, setBusy] = useState<"run" | "switch" | "remove" | null>(null);

  const schedule = data?.schedule ?? null;
  const running = schedule?.lastStatus === "running";
  const waits = schedule?.enabled === true && schedule.every !== null;
  const live = useJobEventsLive();
  /** The layer's job that ended last: the run that had it is settled a moment later. */
  const [endedJob, setEndedJob] = useState<string | null>(null);
  const jobRuns = schedule !== null && schedule.jobId !== null && schedule.jobId !== endedJob;
  const runningMs = live && jobRuns ? LOOSE_POLL_MS : POLL_MS;
  useEffect(
    () => setPollMs(running ? runningMs : waits ? IDLE_POLL_MS : 0),
    [running, runningMs, waits],
  );
  useJobEvents((event, onlyProgress) => {
    if (event.layerId !== layer.id || onlyProgress) return;
    if (isJobFinished(event.status)) setEndedJob(event.id);
    void mutate();
  }, schedule !== null);
  // What came while the stream was away is not replayed.
  const wasLive = useRef(live);
  useEffect(() => {
    if (live && live !== wasLive.current) void mutate();
    wasLive.current = live;
  }, [live, mutate]);

  // A run that ended may have changed everything shown about the layer.
  const lastRun = running ? "running" : (schedule?.lastRunAt ?? null);
  const before = useRef<string | null | undefined>(undefined);
  const reload = useRef(reloadLayer);
  reload.current = reloadLayer;
  useEffect(() => {
    if (!data) return;
    const ended = before.current !== undefined && before.current !== lastRun && !running;
    before.current = lastRun;
    if (ended && lastRun !== null) void reload.current();
  }, [data, lastRun, running]);

  const words = wordsFor(layer);
  const store = (next: LayerSchedule | null) => mutate({ schedule: next }, { revalidate: false });
  /** A change drops a run that only waited (D-185); that must not go unsaid. */
  const changed = (text: string, saved: LayerSchedule) =>
    running && saved.lastStatus !== "running" ? `${text} ${words.dropped}` : text;

  /** `failed`: shows the error in place, instead of in a toast. */
  async function act(
    what: "run" | "switch" | "remove",
    work: () => Promise<string>,
    failed: (message: string) => void = toast.error,
  ) {
    setBusy(what);
    try {
      toast.success(await work());
    } catch (caught) {
      failed(layerMessage(caught));
      void mutate();
    } finally {
      setBusy(null);
    }
  }

  const turn = (current: LayerSchedule, enabled: boolean) =>
    act("switch", async () => {
      const answer = await api<{ schedule: LayerSchedule }>(key, {
        method: "PUT",
        body: storedInput(current, enabled),
      });
      await store(answer.schedule);
      return changed(enabled ? "The schedule is on." : "The schedule is off.", answer.schedule);
    });

  return {
    data,
    error,
    isLoading,
    mutate,
    schedule,
    running,
    busy,
    words,
    store,
    changed,
    act,
    turn,
  };
}

export function ScheduleSection({ layer }: { layer: Layer }) {
  const key = scheduleKey(layer.id);
  const { data, error, isLoading, schedule, running, busy, words, store, changed, act, turn } =
    useSchedule(layer);
  const [dialog, setDialog] = useState<"edit" | "remove" | null>(null);

  const isUpload = layer.sourceType === "upload";
  // Each reload would remove the features' photos and files, and can't ask (D-186).
  const canHaveFiles = canHaveAttachments(layer);
  const summary = useAttachmentSummary(canHaveFiles && data && !schedule ? layer.id : null);
  const filesOn = canHaveFiles && layer.attachments?.enabled === true;
  const fileCount = summary.data?.count ?? 0;
  const blockedByFiles = canHaveFiles && !schedule && (filesOn || fileCount > 0);

  const run = () =>
    act("run", async () => {
      const answer = await api<{ schedule: LayerSchedule }>(`${key}/run`, { method: "POST" });
      await store(answer.schedule);
      return words.started;
    });

  const remove = () =>
    act("remove", async () => {
      await api<unknown>(key, { method: "DELETE" });
      await store(null);
      setDialog(null);
      return "The schedule was removed.";
    });

  return (
    <Card
      title={words.title}
      description={words.description}
      actions={
        schedule ? (
          <>
            <Button
              onClick={() => void run()}
              busy={busy === "run"}
              disabled={running || busy !== null}
            >
              {busy !== "run" && <LuRefreshCw className="size-4" aria-hidden />}
              {words.run}
            </Button>
            <ActionsMenu
              label="Schedule actions"
              items={[
                {
                  label: "Edit",
                  icon: <LuPencil className="size-4" aria-hidden />,
                  onSelect: () => setDialog("edit"),
                },
                // Without set times there is nothing to turn off.
                ...(schedule.every !== null
                  ? [
                      {
                        label: schedule.enabled ? "Turn off" : "Turn on",
                        icon: <LuPower className="size-4" aria-hidden />,
                        disabled: busy !== null,
                        onSelect: () => void turn(schedule, !schedule.enabled),
                      },
                    ]
                  : []),
                {
                  label: "Remove",
                  danger: true,
                  icon: <LuTrash2 className="size-4" aria-hidden />,
                  onSelect: () => setDialog("remove"),
                },
              ]}
            />
          </>
        ) : data ? (
          <Button onClick={() => setDialog("edit")} disabled={blockedByFiles}>
            <LuCalendarClock className="size-4" aria-hidden />
            Set up…
          </Button>
        ) : undefined
      }
    >
      {isLoading ? (
        <div className="flex justify-center py-4">
          <Spinner label="Loading the schedule" />
        </div>
      ) : error && !data ? (
        <Alert title="The schedule could not be loaded">{error.message}</Alert>
      ) : !schedule ? (
        <div className="space-y-2 text-sm text-neutral-600">
          <p>{words.none}</p>
          {blockedByFiles && (
            <p>
              {fileCount > 0
                ? `Its features have ${filesText(fileCount)}, which every reload would remove. To set up a schedule, ${filesOn ? "" : "turn Photos and files on, "}delete them, then turn Photos and files off.`
                : "Photos and files are on for this layer, and every reload would remove them. To set up a schedule, turn them off under Photos and files first."}
            </p>
          )}
        </div>
      ) : (
        <ScheduleDetails
          schedule={schedule}
          words={words}
          busy={busy !== null}
          onTurnOn={() => void turn(schedule, true)}
        />
      )}
      {dialog === "edit" && data && (
        <ScheduleDialog
          layer={layer}
          schedule={schedule}
          onClose={() => setDialog(null)}
          onSaved={async (saved) => {
            await store(saved);
            setDialog(null);
            toast.success(changed("Saved.", saved));
          }}
        />
      )}
      <ConfirmDialog
        open={dialog === "remove"}
        onOpenChange={(open) => !open && busy === null && setDialog(null)}
        title="Remove the schedule?"
        confirmLabel="Remove"
        tone="danger"
        busy={busy === "remove"}
        onConfirm={() => void remove()}
      >
        {isUpload
          ? "The address and its header are forgotten. The layer keeps the data it has."
          : "The layer is then refreshed only when someone presses Refresh."}
      </ConfirmDialog>
    </Card>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-3 gap-3 py-2">
      <dt className="text-neutral-500">{label}</dt>
      <dd className="col-span-2 min-w-0 break-words text-neutral-900">{children}</dd>
    </div>
  );
}

/** "in 3 hours", with the date and time beside it. */
function When({ iso }: { iso: string }) {
  return (
    <time dateTime={iso}>
      {formatRelative(iso)} <span className="text-neutral-500">({formatDateTime(iso)})</span>
    </time>
  );
}

export function ScheduleDetails({
  schedule,
  words,
  follows = false,
  busy,
  onTurnOn,
}: {
  schedule: LayerSchedule;
  words: Words;
  /** It also runs when a source changes (D-253). */
  follows?: boolean;
  busy: boolean;
  onTurnOn: () => void;
}) {
  const { lastStatus, lastRunAt, jobId, failures } = schedule;
  const local = localTimeText(schedule);
  // The data was replaced and only the build after it failed (the runner's words).
  const loaded = schedule.lastError?.startsWith("The new data is loaded") ?? false;
  // A run that found nothing new has no job: `jobId` is then an earlier run's, if any.
  const jobLink = jobId && lastStatus !== "unchanged" && (
    <Link href={`/jobs/${jobId}`} className="text-link hover:underline">
      Open the job
    </Link>
  );
  return (
    <div className="space-y-3">
      {schedule.stopped ? (
        <Alert title={`Stopped after ${failures} failures in a row`}>
          {schedule.lastError && <p className="break-words">{schedule.lastError}</p>}
          <p className="mt-1">
            {!loaded && "The layer keeps the data it had. "}Fix the cause, then turn it on.
          </p>
          <div className="mt-2">
            <Button onClick={onTurnOn} disabled={busy}>
              Turn on again
            </Button>
          </div>
        </Alert>
      ) : (
        lastStatus === "failed" && (
          <Alert title={failures > 1 ? `The last ${failures} runs failed` : "The last run failed"}>
            {schedule.lastError && <p className="break-words">{schedule.lastError}</p>}
            {!loaded && <p className="mt-1">The layer keeps the data it had.</p>}
          </Alert>
        )
      )}
      <dl className="divide-y divide-neutral-100 text-sm">
        {schedule.url !== null && (
          <Row label="Address">
            <span className="font-mono text-xs break-all">{shownAddress(schedule.url)}</span>
          </Row>
        )}
        {schedule.hasHeader && (
          <Row label="Header">
            <span className="font-mono text-xs">{schedule.headerName}</span>{" "}
            <span className="text-neutral-500">(value stored, not shown)</span>
          </Row>
        )}
        <Row label="When">
          {follows && "When a source changes"}
          {/* With set times, the next run says so. */}
          {follows && schedule.every === null && !schedule.enabled && !schedule.stopped && (
            <>
              {" "}
              <Badge>Paused</Badge>
            </>
          )}
          {follows && schedule.every !== null && (
            <span className="block">{scheduleText(schedule)}</span>
          )}
          {!follows && scheduleText(schedule)}
          {local && <span className="block text-neutral-500">{local}</span>}
        </Row>
        {schedule.every !== null && (
          <Row label="Next run">
            {!schedule.enabled ? (
              <Badge tone={schedule.stopped ? "red" : "gray"}>
                {schedule.stopped ? "Stopped" : "Off"}
              </Badge>
            ) : schedule.nextRunAt ? (
              <When iso={schedule.nextRunAt} />
            ) : (
              "—"
            )}
          </Row>
        )}
        <Row label="Last run">
          <div aria-live="polite">
            {lastStatus === "running" ? (
              <span className="inline-flex flex-wrap items-center gap-2">
                <Spinner className="size-4 text-neutral-500" />
                Running now {jobLink}
              </span>
            ) : lastStatus === null || lastRunAt === null ? (
              words.never
            ) : (
              <>
                {lastStatus === "failed"
                  ? "Failed"
                  : lastStatus === "cancelled"
                    ? "Cancelled"
                    : lastStatus === "unchanged"
                      ? words.unchanged
                      : words.ok}{" "}
                <When iso={lastRunAt} />
                {jobLink && <span className="block">{jobLink}</span>}
              </>
            )}
          </div>
        </Row>
        {schedule.setBy && <Row label="Set by">{schedule.setBy.name}</Row>}
      </dl>
    </div>
  );
}

/** The form field a refusal belongs to; the rest goes under the form. */
function fieldOf(error: unknown, form: ScheduleForm): keyof ScheduleErrors | null {
  if (!(error instanceof ApiError)) return null;
  switch (error.code) {
    case "url_not_allowed":
    case "url_required":
    case "invalid_url":
      return "url";
    // Only an admin changes the header of a private address an admin set.
    case "admin_required":
      return form.headerValue.trim() ? "headerValue" : "headerName";
    case "invalid_header":
      return "headerName";
    case "secrets_key_missing":
      return "headerValue";
    default:
      return null;
  }
}

export function ScheduleDialog({
  layer,
  schedule,
  onClose,
  onSaved,
}: {
  layer: Layer;
  schedule: LayerSchedule | null;
  onClose: () => void;
  onSaved: (schedule: LayerSchedule) => Promise<void>;
}) {
  const isUpload = layer.sourceType === "upload" && !layer.hasRecipe;
  const words = wordsFor(layer);
  const [form, setForm] = useState<ScheduleForm>(() => formFor(schedule));
  const [errors, setErrors] = useState<ScheduleErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const set = (change: Partial<ScheduleForm>) => {
    setForm((current) => ({ ...current, ...change }));
    setErrors({});
    setFormError(null);
  };

  async function submit() {
    const checked = scheduleInput(form, schedule, isUpload);
    if (!checked.ok) {
      setErrors(checked.errors);
      return;
    }
    setErrors({});
    setFormError(null);
    setBusy(true);
    try {
      const answer = await api<{ schedule: LayerSchedule }>(scheduleKey(layer.id), {
        method: "PUT",
        body: checked.input,
      });
      await onSaved(answer.schedule);
    } catch (caught) {
      const field = fieldOf(caught, form);
      if (field) setErrors({ [field]: layerMessage(caught) });
      else setFormError(layerMessage(caught));
      setBusy(false);
    }
  }

  const time = formTime(form);
  const local = time && localTimeText(time);
  const kept = keepsHeader(form, schedule);
  return (
    <FormDialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={words.title}
      description={
        isUpload
          ? `Each reload replaces the layer's data, and with it any edits made in ${APP_NAME}. Styles, permissions and maps stay.`
          : "A published layer is also rebuilt."
      }
      submitLabel="Save"
      busy={busy}
      onSubmit={() => void submit()}
    >
      {isUpload && (
        <>
          <TextField
            label="Address"
            description={`A ${layer.kind === "raster" ? "raster" : "vector"} file of a kind you can upload.`}
            placeholder="https://data.example.org/roads.gpkg"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            value={form.url}
            error={errors.url}
            onChange={(event) => set({ url: event.target.value })}
          />
          <div className="grid gap-3 sm:grid-cols-2">
            <TextField
              label="Header (optional)"
              placeholder="Authorization"
              autoComplete="off"
              spellCheck={false}
              value={form.headerName}
              error={errors.headerName}
              onChange={(event) => set({ headerName: event.target.value })}
            />
            <TextField
              label="Header value"
              type="password"
              autoComplete="new-password"
              spellCheck={false}
              placeholder={kept ? "Stored" : ""}
              description={
                kept
                  ? "Leave it empty to keep the stored value."
                  : schedule?.hasHeader && form.headerName.trim()
                    ? "The address changed, so enter the value again. The stored one is only for the old address."
                    : "Stored encrypted and never shown again."
              }
              value={form.headerValue}
              error={errors.headerValue}
              onChange={(event) => set({ headerValue: event.target.value })}
            />
          </div>
        </>
      )}
      <SelectField
        label="How often"
        value={form.every}
        options={[
          { value: "hour", label: "Every hour" },
          { value: "day", label: "Every day" },
          { value: "week", label: "Every week" },
          ...(isUpload || layer.hasRecipe
            ? [
                {
                  value: "",
                  label: layer.hasRecipe ? "Not at set times" : "Only when someone asks",
                },
              ]
            : []),
        ]}
        onChange={(event) => set({ every: event.target.value as ScheduleForm["every"] })}
      />
      {form.every !== "" && (
        <div>
          <div className="grid gap-3 sm:grid-cols-2">
            {form.every === "week" && (
              <SelectField
                label="Day (UTC)"
                value={form.weekday}
                options={WEEKDAYS.map((label, index) => ({ value: String(index + 1), label }))}
                onChange={(event) => set({ weekday: event.target.value })}
              />
            )}
            {form.every === "hour" ? (
              <NumberTextField
                label="Minute of the hour (UTC)"
                min={0}
                max={59}
                value={form.minute}
                error={errors.minute}
                onChange={(minute) => set({ minute })}
              />
            ) : (
              <TextField
                label="Time (UTC)"
                type="time"
                value={form.time}
                error={errors.time}
                onChange={(event) => set({ time: event.target.value })}
              />
            )}
          </div>
          <p aria-live="polite" className="mt-1 text-xs text-neutral-600">
            {time && scheduleText(time)}
            {local && `, which is ${local}`}
            {time && "."}
          </p>
        </div>
      )}
      {schedule?.stopped ? (
        <p className="text-sm text-neutral-600">
          The schedule stopped after too many failures. Saving turns it on again.
        </p>
      ) : (
        !enabledAfterSave(schedule) && (
          <p className="text-sm text-neutral-600">
            The schedule is off, and stays off when you save.
          </p>
        )
      )}
      {formError && <Alert>{formError}</Alert>}
    </FormDialog>
  );
}
