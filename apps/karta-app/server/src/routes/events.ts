import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { AuthEnv, CurrentUser } from "../auth/guard.js";
import { can } from "../auth/roles.js";
import { isRoutine, type JobEvent, type JobEventSource } from "../jobs/events.js";
import type { NoticeKind, NoticeSource } from "../notices/events.js";
import type { RouteDoc } from "../openapi/types.js";

export interface EventRouteOptions {
  /**
   * The person as they are now, from the request's session or API key: asked
   * before job changes are sent, so a stream never outlives a lost role, team,
   * session or key by an event. A key's is also asked at each ping. Null ends the stream. Without it the user the stream was
   * opened with is used (tests).
   */
  personNow?: ((headers: Headers) => Promise<CurrentUser | null>) | undefined;
  /** Which of these layers a non-admin manages now (D-169); none without it. */
  managedOf?: ((user: CurrentUser, layerIds: string[]) => Promise<ReadonlySet<string>>) | undefined;
  /** What else the bell shows, and when it may have changed (D-278). */
  notices?: NoticeSource | undefined;
  /** How often a ping keeps the stream open through proxies; 25 s by default. */
  pingMs?: number | undefined;
  /**
   * How long one stream lasts before the server ends it; the browser reconnects
   * and the session is checked again. 15 minutes by default.
   */
  maxDurationMs?: number | undefined;
}

/** How many changes a slow client may fall behind before the oldest are dropped. */
const MAX_QUEUED = 500;

/**
 * Admins see every job; publishers also those of the layers they manage
 * (D-169), `managed`; other users only the jobs they started (D-145).
 */
export const jobVisibleTo = (
  user: CurrentUser,
  event: JobEvent,
  managed: ReadonlySet<string> = new Set(),
): boolean =>
  user.isAdmin ||
  event.createdBy === user.id ||
  (event.layerId !== null && can(user, "manage_layers") && managed.has(event.layerId));

/** The bell's lists that the person can ask for, besides jobs (D-278). */
const noticesFor = (user: CurrentUser): NoticeKind[] => [
  ...(can(user, "manage_layers") ? (["schedules"] as const) : []),
  ...(user.isAdmin ? (["webhooks", "background"] as const) : []),
];

/**
 * Whether the change is worth asking about: cheap, from the person as last
 * seen, so most streams ignore most jobs without a query.
 */
const mayConcern = (user: CurrentUser, event: JobEvent): boolean =>
  jobVisibleTo(user, event, new Set(event.layerId ? [event.layerId] : []));

/**
 * `GET /api/events` (D-145): job changes as server-sent events, so the panel
 * refreshes lists and tells the user when their jobs finish. Without a source
 * the stream sends only pings.
 *
 * `event: live` says whether job changes reach this stream (D-276). True also means
 * that earlier ones may have been missed: the panel then asks for what it shows, and
 * only while it is true may it do without a short timer.
 *
 * `event: notice` names one of the bell's other lists, which may have changed (D-278).
 * It says nothing of what changed, so it needs no check: the list's own route has one.
 */
export function eventRoutes(
  source: JobEventSource | undefined,
  options: EventRouteOptions = {},
): Hono<AuthEnv> {
  const pingMs = options.pingMs ?? 25_000;
  const maxDurationMs = options.maxDurationMs ?? 15 * 60_000;
  const routes = new Hono<AuthEnv>();

  routes.get("/events", (c) => {
    let user = c.var.user;
    const headers = c.req.raw.headers;
    /** What the person may see of these changes now; undefined once they may not be here. */
    const visible = async (events: JobEvent[]): Promise<JobEvent[] | undefined> => {
      if (options.personNow) {
        const now = await options.personNow(headers);
        if (!now || now.id !== user.id) return undefined;
        user = now;
      }
      const layerIds = new Set<string>();
      if (!user.isAdmin && can(user, "manage_layers")) {
        for (const e of events) if (e.layerId && e.createdBy !== user.id) layerIds.add(e.layerId);
      }
      const managed =
        layerIds.size > 0 && options.managedOf
          ? await options.managedOf(user, [...layerIds])
          : new Set<string>();
      return events
        .filter((e) => jobVisibleTo(user, e, managed))
        .map((e) => ({ ...e, routine: isRoutine(e, user.id) }));
    };
    // Proxies such as nginx otherwise hold the stream back.
    c.header("X-Accel-Buffering", "no");
    c.header("Cache-Control", "no-cache, no-transform");
    return streamSSE(c, async (stream) => {
      const queue: JobEvent[] = [];
      const noticesDue = new Set<NoticeKind>();
      let pingDue = false;
      let liveDue = true;
      let closed = false;
      let wake: (() => void) | undefined;
      const nudge = () => {
        const resolve = wake;
        wake = undefined;
        resolve?.();
      };
      const unsubscribe =
        source?.subscribe((event) => {
          if (!mayConcern(user, event)) return;
          queue.push(event);
          if (queue.length > MAX_QUEUED) {
            queue.shift();
            liveDue = true;
          }
          nudge();
        }) ?? (() => {});
      const unwatch =
        source?.onListening?.(() => {
          liveDue = true;
          nudge();
        }) ?? (() => {});
      const kinds = noticesFor(user);
      const unnotice =
        (kinds.length > 0 &&
          options.notices?.subscribe(kinds, (kind) => {
            noticesDue.add(kind);
            nudge();
          })) ||
        (() => {});
      const ping = setInterval(() => {
        pingDue = true;
        nudge();
      }, pingMs);
      const end = setTimeout(() => close(), maxDurationMs);
      const close = () => {
        closed = true;
        nudge();
      };
      stream.onAbort(close);
      // The browser connects again, to another replica.
      source?.stopping?.addEventListener("abort", close, { once: true });
      if (source?.stopping?.aborted) close();
      try {
        // The first message sets the browser's reconnect delay and confirms the stream is open.
        await stream.writeSSE({ event: "ping", data: "{}", retry: 5000 });
        while (!closed) {
          if (liveDue) {
            liveDue = false;
            const live = source?.listening === true;
            await stream.writeSSE({ event: "live", data: JSON.stringify({ live }) });
            continue;
          }
          const [of] = noticesDue;
          if (of) {
            noticesDue.delete(of);
            await stream.writeSSE({ event: "notice", data: JSON.stringify({ of }) });
            continue;
          }
          if (queue.length === 0 && !pingDue) {
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
            continue;
          }
          // All that is waiting, with one check.
          const events = queue.splice(0);
          if (events.length > 0) {
            const shown = await visible(events);
            // Signed out, disabled or deleted: the browser reconnects and is refused.
            if (!shown) break;
            for (const event of shown) {
              await stream.writeSSE({ event: "job", id: event.id, data: JSON.stringify(event) });
            }
          } else if (pingDue) {
            pingDue = false;
            // A stream of a revoked or expired key ends, also when nothing happens (D-172).
            if (user.key && !(await visible([]))) break;
            await stream.writeSSE({ event: "ping", data: "{}" });
          }
        }
      } finally {
        unsubscribe();
        unwatch();
        unnotice();
        // The signal lives as long as the process: a listener left on it would too.
        source?.stopping?.removeEventListener("abort", close);
        clearInterval(ping);
        clearTimeout(end);
      }
    });
  });

  return routes;
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

export const eventDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/events",
    operationId: "streamEvents",
    tag: "Jobs",
    summary: "Stream job changes",
    description:
      "Server-sent events (`text/event-stream`, D-145). `event: job` carries a job change as JSON: `id`, `type`, `status`, `progress`, `createdBy`, `layerId`, `uploadId`, `finishedAt`, `routine` (it succeeded and isn't news to the person listening, as with `routine` of `GET /api/jobs`). It is sent for every new job and every change of status, progress, error or end time. Admins receive every job; publishers the jobs they started and those of layers they manage (D-169); other users only the jobs they started. This is checked again before each change is sent, so a lost role, team, session or API key counts at once. `event: live` says in `live`, true or false, whether job changes reach the stream at the moment (D-276): it comes at the start, at each change, and with `true` again when changes may have been missed. `event: notice` names in `of` a list that may have changed (D-278): `schedules` (`GET /api/schedules/failures`, for those who manage layers), and for admins `webhooks` (`GET /api/webhooks`) and `background` (`GET /api/background`). `event: ping` is sent every 25 seconds. The server ends a stream after 15 minutes; browsers reconnect after the `retry` of 5 seconds, and the session is checked again. Changes made while no stream is open are not replayed: read `GET /api/jobs` for the current state, each time `live` comes with `true`.",
    auth: "user",
    stability: "internal",
    responses: {
      200: {
        description: "The event stream; it stays open.",
        contentType: "text/event-stream",
      },
    },
  },
];
