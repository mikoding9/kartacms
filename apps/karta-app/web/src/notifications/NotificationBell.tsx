/**
 * The notification bell (D-145): work that finished or failed, newest first, with
 * a count of what came since the user last marked it read. Publishers and admins see
 * the jobs the server lists for them (GET /api/jobs, D-169); other users their own
 * exports (GET /api/exports). Layers whose scheduled refresh failed come with the
 * jobs (D-176), as a failed download has none; admins also see webhooks Karta turned
 * off (D-177) and background work that stands still (D-185). The list is refetched
 * when the job event stream says a job finished, and when the stream comes back, as it
 * does not replay what it missed. The rest, which no event tells for certain, is asked
 * for every five minutes, when the bell is opened, and when the tab is looked at again
 * (D-276). Without the stream all of it is asked for every minute. The user gets a toast when one of
 * their own jobs ends while they are elsewhere. "Last seen" is kept per user in
 * this browser.
 */
import { Button as BaseButton } from "@base-ui/react/button";
import { Popover } from "@base-ui/react/popover";
import { useRef, useState } from "react";
import { LuBell, LuCircleCheck, LuCircleX } from "react-icons/lu";
import useSWR, { useSWRConfig } from "swr";
import { Link, useLocation } from "wouter";
import { excerpt, jobOutcome, usePolledSWR } from "../activity/shared.tsx";
import { type ApiError, api } from "../api/client.ts";
import type {
  BackgroundStatus,
  ExportJson,
  Job,
  Layer,
  ScheduleFailure,
  Webhook,
} from "../api/types.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { importPage, importsKey } from "../photoImport/api.ts";
import { importTitle, isPhotoImport, refusal } from "../photoImport/notices.ts";
import type { PhotoImport } from "../photoImport/types.ts";
import { WEBHOOKS_KEY } from "../settings/webhooks.ts";
import { Tooltip } from "../ui/controls.tsx";
import { toast } from "../ui/toast.tsx";
import { useBackgroundStatus } from "./background.ts";
import { isJobFinished, type JobEvent, useJobEvents } from "./events.ts";
import { relativeTime } from "./format.ts";
import { CHECK_MS, refetchSoon, useCheckedSWR } from "./refetch.ts";

const cx = (...classes: (string | false | null | undefined)[]) => classes.filter(Boolean).join(" ");

/** How long after its job a schedule's run is looked at. */
const SETTLED_MS = 2_000;

const FINISHED = "succeeded,failed";

/**
 * What the bell lists: the finished jobs the server lists for publishers and
 * admins, the user's own exports for others. What a schedule did without
 * trouble is left out (`routine`), or an hourly reload would fill the bell; so is
 * each photo or PDF that was processed, and a zip of photos somebody else sent.
 */
export function notificationsUrl(hasJobs: boolean): string {
  return hasJobs
    ? `/api/jobs?${new URLSearchParams({ sort: "-finished", limit: "20", status: FINISHED, routine: "false" })}`
    : `/api/exports?${new URLSearchParams({ sort: "-created", limit: "20", status: FINISHED })}`;
}

/** One line in the bell. */
export interface Notice {
  id: string;
  title: string;
  /** What it is about, under the title, when the title does not say. */
  subject?: string | null;
  failed: boolean;
  error: string | null;
  /** When it finished; an export's request time, as exports carry no finish time. */
  at: string;
  /** `at` only places it in the list: when it happened is not known. */
  undated?: boolean;
  href: string | null;
  /** A photo import's job (D-190): the title names its layer, whose name is asked for. */
  photos?: { type: string; layerId: string };
}

/** The answer of either list, as notices. */
export function toNotices(
  data: { jobs?: Job[]; exports?: ExportJson[] } | undefined,
  hasJobs: boolean,
): Notice[] {
  if (!data) return [];
  if (data.jobs) {
    const { jobs } = data;
    return jobs.flatMap((job) =>
      !isAnswered(job, jobs) &&
      job.finishedAt &&
      (job.status === "succeeded" || job.status === "failed")
        ? [
            {
              id: job.id,
              title: jobOutcome(job.type, job.status === "failed"),
              subject: job.subject ?? null,
              failed: job.status === "failed",
              error: job.error,
              at: job.finishedAt,
              href: jobHref(job, hasJobs),
              ...photoNotice(job),
            },
          ]
        : [],
    );
  }
  return (data.exports ?? []).flatMap((item) =>
    item.status === "succeeded" || item.status === "failed"
      ? [
          {
            id: item.id,
            title: `Export of ${item.layer?.title ?? item.filename} ${item.status === "failed" ? "failed" : "is ready"}`,
            failed: item.status === "failed",
            error: item.error,
            at: item.createdAt,
            href: "/files/exports",
          },
        ]
      : [],
  );
}

function photoNotice(job: Job): Partial<Notice> {
  if (!isPhotoImport(job.type) || !job.layerId) return {};
  const refused = refusal(job.result);
  const failed = job.status === "failed" || refused !== null;
  return {
    title: importTitle(job.type, failed, undefined),
    // The title names the layer.
    subject: null,
    failed,
    error: refused ?? job.error,
    photos: { type: job.type, layerId: job.layerId },
  };
}

/** A zip that was ready to check, and whose photos have been added since: no news any more. */
const isAnswered = (job: Job, jobs: Job[]) =>
  job.type === "attachment_import_read" &&
  jobs.some(
    (other) =>
      other.type === "attachment_import" &&
      other.layerId === job.layerId &&
      other.createdAt > job.createdAt,
  );

const newestFirst = (notices: Notice[]) =>
  notices.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));

export const SCHEDULE_FAILURES_KEY = "/api/schedules/failures";

/**
 * The jobs with the layers whose scheduled run failed (D-176), newest first. A
 * run whose job failed is in both lists: it is shown once, by its layer's name,
 * at the time the job ended.
 */
export function withScheduleFailures(
  notices: Notice[],
  failures: ScheduleFailure[] | undefined,
): Notice[] {
  if (!failures?.length) return notices;
  const jobs = new Map(notices.map((notice) => [notice.id, notice]));
  const merged = failures.map((failure): Notice => {
    const found = failure.jobId ? jobs.get(failure.jobId) : undefined;
    const job = found?.failed ? found : undefined;
    if (job) jobs.delete(job.id);
    const { title, id } = failure.layer;
    return {
      id: `schedule:${id}:${failure.endedAt}`,
      title: failure.stopped
        ? `The schedule of ${title} stopped`
        : `Scheduled refresh of ${title} failed`,
      failed: true,
      error: failure.error,
      at: job && job.at > failure.endedAt ? job.at : failure.endedAt,
      href: `/layers/${id}`,
    };
  });
  return newestFirst([...merged, ...jobs.values()]);
}

/** With the webhooks Karta turned off itself (D-177), for admins. */
export function withStoppedWebhooks(notices: Notice[], webhooks: Webhook[] | undefined): Notice[] {
  const stopped = (webhooks ?? []).flatMap((webhook): Notice[] =>
    webhook.stopped && webhook.stoppedAt
      ? [
          {
            id: `webhook:${webhook.id}:${webhook.stoppedAt}`,
            title: `The webhook ${webhook.name} was turned off`,
            failed: true,
            error: "Messages could not be delivered.",
            at: webhook.stoppedAt,
            href: `/settings/webhooks/${webhook.id}`,
          },
        ]
      : [],
  );
  return stopped.length === 0 ? notices : newestFirst([...notices, ...stopped]);
}

/** How long after the last round the server calls the background work stalled. */
const STALLED_AFTER_MS = 5 * 60_000;

/**
 * With the background work or the worker that stands still (D-185, D-239), for admins. It is dated from
 * when it counted as stalled, not from the last round, or someone who marked all
 * read in between would never see it as new. Work that never ran has no date: it
 * is new each time the panel is opened (`openedAt`).
 */
export function withStalledBackground(
  notices: Notice[],
  status: BackgroundStatus | undefined,
  openedAt: string,
): Notice[] {
  if (status?.workerStalled) {
    const { workerSeenAt: seenAt } = status;
    const notice: Notice = {
      id: `worker:${seenAt ?? "never"}`,
      title: seenAt ? "The worker has stopped" : "The worker has never started",
      failed: true,
      error: "Uploads and other jobs wait until it runs. See the Dashboard.",
      at: seenAt ? new Date(Date.parse(seenAt) + STALLED_AFTER_MS).toISOString() : openedAt,
      undated: seenAt === null,
      href: "/",
    };
    return newestFirst([...notices, notice]);
  }
  if (!status?.stalled) return notices;
  const { lastRoundAt } = status;
  const notice: Notice = {
    id: `background:${lastRoundAt ?? "never"}`,
    title: lastRoundAt ? "Background work has stopped" : "Background work has never started",
    failed: true,
    error: "Scheduled reloads wait until it runs. See the Dashboard.",
    at: lastRoundAt ? new Date(Date.parse(lastRoundAt) + STALLED_AFTER_MS).toISOString() : openedAt,
    undated: lastRoundAt === null,
    href: "/",
  };
  return newestFirst([...notices, notice]);
}

export const seenKey = (userId: string) => `karta.notifications.seen.${userId}`;

/** When the user last marked notifications read; the first visit starts the clock now. */
function readSeen(userId: string): string {
  try {
    const stored = localStorage.getItem(seenKey(userId));
    if (stored) return stored;
    const now = new Date().toISOString();
    localStorage.setItem(seenKey(userId), now);
    return now;
  } catch {
    return new Date().toISOString();
  }
}

/**
 * Where a job leads: the job for those with the Jobs page, a photo import to its
 * layer's imports, My exports for others' exports.
 */
export function jobHref(
  job: Pick<Job, "id" | "type"> & { layerId?: string | null },
  hasJobs: boolean,
): string | null {
  if (hasJobs && job.layerId && isPhotoImport(job.type)) return `/layers/${job.layerId}/photos`;
  if (hasJobs) return `/jobs/${job.id}`;
  if (job.type === "export") return "/files/exports";
  return null;
}

/**
 * Tells of an import that is ready to check, or over (D-190). The event only says that
 * the job went well, as it does for a zip that was refused: the layer's newest import
 * says what came of it. Without an answer the bell's list still tells.
 */
async function toastImport(event: JobEvent, layerId: string, location: () => string) {
  const [layer, imports] = await Promise.all([
    api<{ layer: Layer }>(`/api/layers/${encodeURIComponent(layerId)}`).catch(() => null),
    api<{ imports: PhotoImport[] }>(importsKey(layerId)).catch(() => null),
  ]);
  const newest = imports?.imports[0];
  if (!newest) return;
  const failed = event.status === "failed" || newest.status === "failed";
  // Answered, or stopped, in the meantime.
  const over = newest.status === "done" || newest.status === "undone";
  if (!failed && !(event.type === "attachment_import_read" ? newest.status === "preview" : over)) {
    return;
  }
  // Already looking at it, or at the page that leads to it.
  const href = importPage(layerId, newest.id);
  if (location() === href || location() === importPage(layerId)) return;
  const reason = failed ? newest.error : null;
  (failed ? toast.error : toast.success)(
    <>
      {reason && <>{reason} </>}
      <Link href={href} className="font-medium underline">
        {event.type === "attachment_import_read" && !failed ? "Check them" : "See the import"}
      </Link>
    </>,
    importTitle(event.type, failed, layer?.layer.title),
  );
}

// The bell is drawn twice (sidebar and the small-screen top bar); a job is toasted once.
const toasted = new Set<string>();

export function resetNotificationsForTests(): void {
  toasted.clear();
}

export function NotificationBell({ collapsed }: { collapsed: boolean }) {
  const user = useCurrentUser();
  const hasJobs = can(user, "manage_layers");
  const [location] = useLocation();
  const locationRef = useRef(location);
  locationRef.current = location;
  const [open, setOpen] = useState(false);
  const [seen, setSeen] = useState(() => readSeen(user.id));
  const { mutate } = useSWRConfig();
  const listKey = notificationsUrl(hasJobs);
  const { data } = usePolledSWR<{ jobs?: Job[]; exports?: ExportJson[] }>(listKey, () => CHECK_MS, {
    // The events are heard below, where some of them also make a toast.
    matchEvent: () => false,
  });
  const schedules = useCheckedSWR<{ failures: ScheduleFailure[] }>(
    hasJobs ? SCHEDULE_FAILURES_KEY : null,
  );
  const webhooks = useCheckedSWR<{ webhooks: Webhook[] }>(
    can(user, "administer") ? WEBHOOKS_KEY : null,
  );

  const background = useBackgroundStatus();
  const [openedAt] = useState(() => new Date().toISOString());

  useJobEvents((event: JobEvent) => {
    if (!isJobFinished(event.status) || event.status === "cancelled") return;
    // A feature's form shows its files itself, and the list leaves them out; so it does
    // somebody else's zip of photos.
    if (event.routine && (event.type === "attachment_process" || isPhotoImport(event.type))) return;
    // For a routine job too: a retry that went well takes its failure off the list.
    refetchSoon(mutate, listKey);
    // The schedule's run is settled a moment after its job.
    if (hasJobs && event.type !== "export") {
      refetchSoon(mutate, SCHEDULE_FAILURES_KEY, SETTLED_MS);
    }
    if (event.routine) return;
    if (event.createdBy !== user.id || toasted.has(event.id)) return;
    toasted.add(event.id);
    // Already looking at it: the page shows the outcome.
    if (location === `/jobs/${event.id}`) return;
    if (event.type === "export" && location.startsWith("/files/exports")) return;
    if (isPhotoImport(event.type) && event.layerId) {
      void toastImport(event, event.layerId, () => locationRef.current);
      return;
    }
    const href = jobHref(event, hasJobs);
    const content = href ? (
      <Link href={href} className="font-medium underline">
        {event.type === "export" && !hasJobs ? "Open My exports" : "View job"}
      </Link>
    ) : undefined;
    const failed = event.status === "failed";
    (failed ? toast.error : toast.success)(content, jobOutcome(event.type, failed));
  });

  const notices = withStalledBackground(
    withStoppedWebhooks(
      withScheduleFailures(toNotices(data, hasJobs), schedules.data?.failures),
      webhooks.data?.webhooks,
    ),
    background.data,
    openedAt,
  );
  const isUnread = (notice: Notice) => notice.at > seen;
  const unread = notices.filter(isUnread).length;

  const show = (next: boolean) => {
    setOpen(next);
    if (next) for (const checked of [schedules, webhooks, background]) checked.refreshIfOld();
  };

  const markRead = () => {
    const now = new Date().toISOString();
    setSeen(now);
    try {
      localStorage.setItem(seenKey(user.id), now);
    } catch {
      // Private browsing: the read state lasts this page only.
    }
  };

  // The name says what the badge shows, so that voice control finds it by either.
  const count = unread > 9 ? "9+" : String(unread);
  const label = unread > 0 ? `Notifications, ${count} unread` : "Notifications";
  return (
    <Popover.Root open={open} onOpenChange={show}>
      <Tooltip label={label} side={collapsed ? "right" : "bottom"}>
        <Popover.Trigger
          render={<BaseButton />}
          aria-label={label}
          data-tour="notifications"
          className="relative inline-flex size-8 items-center justify-center rounded-md text-neutral-600 hover:bg-neutral-200 hover:text-neutral-900 focus-visible:outline-2 focus-visible:outline-primary-600"
        >
          <LuBell className="size-4" aria-hidden />
          {unread > 0 && (
            <span
              aria-hidden
              className="absolute -top-0.5 -right-0.5 min-w-4 rounded-full bg-red-600 px-1 text-center text-[10px] leading-4 font-semibold text-white"
            >
              {count}
            </span>
          )}
        </Popover.Trigger>
      </Tooltip>
      <Popover.Portal>
        <Popover.Positioner
          side={collapsed ? "right" : "bottom"}
          align="start"
          sideOffset={8}
          className="z-50"
        >
          <Popover.Popup className="w-80 max-w-[calc(100vw-1rem)] rounded-lg border border-neutral-200 bg-surface text-sm shadow-lg outline-none">
            <div className="flex items-center justify-between border-b border-neutral-200 px-3 py-2">
              <Popover.Title className="font-semibold text-neutral-900">
                Notifications
              </Popover.Title>
              <button
                type="button"
                onClick={markRead}
                disabled={unread === 0}
                className="rounded text-xs font-medium text-link hover:underline focus-visible:outline-2 focus-visible:outline-primary-600 disabled:cursor-default disabled:text-neutral-400 disabled:no-underline"
              >
                Mark all read
              </button>
            </div>
            {notices.length === 0 ? (
              <p className="px-3 py-6 text-center text-neutral-500">Nothing yet.</p>
            ) : (
              <ul
                aria-label="Finished work"
                className="max-h-96 divide-y divide-neutral-100 overflow-y-auto"
              >
                {notices.map((notice) => (
                  <NotificationItem
                    key={notice.id}
                    notice={notice}
                    unread={isUnread(notice)}
                    onFollow={() => setOpen(false)}
                  />
                ))}
              </ul>
            )}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

function NotificationItem({
  notice,
  unread,
  onFollow,
}: {
  notice: Notice;
  unread: boolean;
  onFollow: () => void;
}) {
  const { failed, href, photos } = notice;
  const { data } = useSWR<{ layer: Layer }, ApiError>(
    photos ? `/api/layers/${encodeURIComponent(photos.layerId)}` : null,
  );
  const title = photos ? importTitle(photos.type, failed, data?.layer.title) : notice.title;
  const Icon = failed ? LuCircleX : LuCircleCheck;
  const body = (
    <>
      <Icon
        className={cx("mt-0.5 size-4 shrink-0", failed ? "text-red-600" : "text-green-600")}
        aria-hidden
      />
      <span className="min-w-0 flex-1">
        <span className="block font-medium text-neutral-900">{title}</span>
        {notice.subject && (
          <span className="block truncate text-neutral-700" title={notice.subject}>
            {notice.subject}
          </span>
        )}
        {failed && notice.error && (
          <span className="block truncate text-xs text-red-700">{excerpt(notice.error, 60)}</span>
        )}
        {!notice.undated && (
          <time dateTime={notice.at} className="block text-xs text-neutral-500">
            {relativeTime(notice.at)}
          </time>
        )}
      </span>
      {unread && (
        <span className="mt-1.5 size-2 shrink-0 rounded-full bg-primary-600">
          <span className="sr-only">Unread</span>
        </span>
      )}
    </>
  );
  const row = "flex items-start gap-2 px-3 py-2";
  return (
    <li>
      {href ? (
        <Link
          href={href}
          onClick={onFollow}
          className={cx(
            row,
            "hover:bg-neutral-50 focus-visible:outline-2 focus-visible:outline-primary-600",
          )}
        >
          {body}
        </Link>
      ) : (
        <div className={row}>{body}</div>
      )}
    </li>
  );
}
