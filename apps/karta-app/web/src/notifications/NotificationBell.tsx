/**
 * The notification bell (D-145): work that finished or failed, newest first, with
 * a count of what came since the user last marked it read. Publishers and admins see
 * the jobs the server lists for them (GET /api/jobs, D-169); other users their own
 * exports (GET /api/exports). Layers whose scheduled refresh failed come with the
 * jobs (D-176), as a failed download has none; admins also see webhooks Karta turned
 * off (D-177) and background work that stands still (D-185). The list is refetched
 * when the job event stream says a job finished, and every minute as a safety net
 * (the stream does not replay what it missed). The user gets a toast when one of
 * their own jobs ends while they are elsewhere. "Last seen" is kept per user in
 * this browser.
 */
import { Button as BaseButton } from "@base-ui/react/button";
import { Popover } from "@base-ui/react/popover";
import { useState } from "react";
import { LuBell, LuCircleCheck, LuCircleX } from "react-icons/lu";
import useSWR from "swr";
import { Link, useLocation } from "wouter";
import { excerpt, jobTypeLabel } from "../activity/shared.tsx";
import type { ApiError } from "../api/client.ts";
import type { BackgroundStatus, ExportJson, Job, ScheduleFailure, Webhook } from "../api/types.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { WEBHOOKS_KEY } from "../settings/webhooks.ts";
import { Tooltip } from "../ui/controls.tsx";
import { toast } from "../ui/toast.tsx";
import { useBackgroundStatus } from "./background.ts";
import { isJobFinished, type JobEvent, useJobEvents } from "./events.ts";
import { relativeTime } from "./format.ts";

const cx = (...classes: (string | false | null | undefined)[]) => classes.filter(Boolean).join(" ");

/** How often the list is refetched without events. */
export const NOTIFICATIONS_REFRESH_MS = 60_000;

const FINISHED = "succeeded,failed";

/**
 * What the bell lists: the finished jobs the server lists for publishers and
 * admins, the user's own exports for others. What a schedule did without
 * trouble is left out (`routine`), or an hourly reload would fill the bell; so is
 * each photo or PDF that was processed.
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
  failed: boolean;
  error: string | null;
  /** When it finished; an export's request time, as exports carry no finish time. */
  at: string;
  /** `at` only places it in the list: when it happened is not known. */
  undated?: boolean;
  href: string | null;
}

/** The answer of either list, as notices. */
export function toNotices(
  data: { jobs?: Job[]; exports?: ExportJson[] } | undefined,
  hasJobs: boolean,
): Notice[] {
  if (!data) return [];
  if (data.jobs) {
    return data.jobs.flatMap((job) =>
      job.finishedAt && (job.status === "succeeded" || job.status === "failed")
        ? [
            {
              id: job.id,
              title: `${jobTypeLabel(job.type)} ${job.status === "failed" ? "failed" : "finished"}`,
              failed: job.status === "failed",
              error: job.error,
              at: job.finishedAt,
              href: jobHref(job, hasJobs),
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
 * With the background work that stands still (D-185), for admins. It is dated from
 * when it counted as stalled, not from the last round, or someone who marked all
 * read in between would never see it as new. Work that never ran has no date: it
 * is new each time the panel is opened (`openedAt`).
 */
export function withStalledBackground(
  notices: Notice[],
  status: BackgroundStatus | undefined,
  openedAt: string,
): Notice[] {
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

/** Told only when they fail. */
const QUIET: ReadonlySet<string> = new Set(["attachment_process", "attachment_import_read"]);

/** An import of many photos (D-190): it is followed on a page of its own. */
const isPhotoImport = (type: string) =>
  type === "attachment_import_read" || type === "attachment_import";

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

// The bell is drawn twice (sidebar and the small-screen top bar); a job is toasted once.
const toasted = new Set<string>();

export function resetNotificationsForTests(): void {
  toasted.clear();
}

export function NotificationBell({ collapsed }: { collapsed: boolean }) {
  const user = useCurrentUser();
  const hasJobs = can(user, "manage_layers");
  const [location] = useLocation();
  const [open, setOpen] = useState(false);
  const [seen, setSeen] = useState(() => readSeen(user.id));
  const { data, mutate } = useSWR<{ jobs?: Job[]; exports?: ExportJson[] }, ApiError>(
    notificationsUrl(hasJobs),
    { refreshInterval: NOTIFICATIONS_REFRESH_MS },
  );

  const schedules = useSWR<{ failures: ScheduleFailure[] }, ApiError>(
    hasJobs ? SCHEDULE_FAILURES_KEY : null,
    { refreshInterval: NOTIFICATIONS_REFRESH_MS },
  );

  const webhooks = useSWR<{ webhooks: Webhook[] }, ApiError>(
    can(user, "administer") ? WEBHOOKS_KEY : null,
    { refreshInterval: NOTIFICATIONS_REFRESH_MS },
  );

  const background = useBackgroundStatus();
  const [openedAt] = useState(() => new Date().toISOString());

  useJobEvents((event: JobEvent) => {
    if (!isJobFinished(event.status) || event.status === "cancelled") return;
    if (hasJobs) void schedules.mutate();
    // A feature's form and an import's page show these themselves, and the list leaves them out.
    if (event.routine && QUIET.has(event.type)) return;
    // For a routine job too: a retry that went well takes its failure off the list.
    void mutate();
    if (event.routine) return;
    if (event.createdBy !== user.id || toasted.has(event.id)) return;
    toasted.add(event.id);
    // Already looking at it: the page shows the outcome.
    if (location === `/jobs/${event.id}`) return;
    if (event.type === "export" && location.startsWith("/files/exports")) return;
    const href = jobHref(event, hasJobs);
    if (isPhotoImport(event.type) && href !== null && location.startsWith(href)) return;
    const label = jobTypeLabel(event.type);
    const content = href ? (
      <Link href={href} className="font-medium underline">
        {event.type === "export" && !hasJobs
          ? "Open My exports"
          : isPhotoImport(event.type)
            ? "See the import"
            : "View job"}
      </Link>
    ) : undefined;
    if (event.status === "failed") toast.error(content, `${label} failed`);
    else toast.success(content, `${label} finished`);
  });

  const notices = withStalledBackground(
    withStoppedWebhooks(
      withScheduleFailures(toNotices(data, hasJobs), schedules.data?.failures),
      webhooks.data?.webhooks,
    ),
    background,
    openedAt,
  );
  const isUnread = (notice: Notice) => notice.at > seen;
  const unread = notices.filter(isUnread).length;

  const markRead = () => {
    const now = new Date().toISOString();
    setSeen(now);
    try {
      localStorage.setItem(seenKey(user.id), now);
    } catch {
      // Private browsing: the read state lasts this page only.
    }
  };

  const label = unread > 0 ? `Notifications, ${unread} unread` : "Notifications";
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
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
              {unread > 9 ? "9+" : unread}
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
  const { failed, href } = notice;
  const Icon = failed ? LuCircleX : LuCircleCheck;
  const body = (
    <>
      <Icon
        className={cx("mt-0.5 size-4 shrink-0", failed ? "text-red-600" : "text-green-600")}
        aria-hidden
      />
      <span className="min-w-0 flex-1">
        <span className="block font-medium text-neutral-900">{notice.title}</span>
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
