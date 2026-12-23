import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { AuthEnv, CurrentUser } from "../auth/guard.js";
import type { JobEvent, JobEventSource } from "../jobs/events.js";
import type { RouteDoc } from "../openapi/types.js";

export interface EventRouteOptions {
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

/** Admins see every job; other users only the jobs they started (D-145). */
export const jobVisibleTo = (user: CurrentUser, event: JobEvent): boolean =>
  user.isAdmin || event.createdBy === user.id;

/**
 * `GET /api/events` (D-145): job changes as server-sent events, so the panel
 * refreshes lists and tells the user when their jobs finish. Without a source
 * the stream sends only pings.
 */
export function eventRoutes(
  source: JobEventSource | undefined,
  options: EventRouteOptions = {},
): Hono<AuthEnv> {
  const pingMs = options.pingMs ?? 25_000;
  const maxDurationMs = options.maxDurationMs ?? 15 * 60_000;
  const routes = new Hono<AuthEnv>();

  routes.get("/events", (c) => {
    const user = c.var.user;
    // Proxies such as nginx otherwise hold the stream back.
    c.header("X-Accel-Buffering", "no");
    c.header("Cache-Control", "no-cache, no-transform");
    return streamSSE(c, async (stream) => {
      const queue: JobEvent[] = [];
      let pingDue = false;
      let closed = false;
      let wake: (() => void) | undefined;
      const nudge = () => {
        const resolve = wake;
        wake = undefined;
        resolve?.();
      };
      const unsubscribe =
        source?.subscribe((event) => {
          if (!jobVisibleTo(user, event)) return;
          queue.push(event);
          if (queue.length > MAX_QUEUED) queue.shift();
          nudge();
        }) ?? (() => {});
      const ping = setInterval(() => {
        pingDue = true;
        nudge();
      }, pingMs);
      const end = setTimeout(() => {
        closed = true;
        nudge();
      }, maxDurationMs);
      stream.onAbort(() => {
        closed = true;
        nudge();
      });
      try {
        // The first message sets the browser's reconnect delay and confirms the stream is open.
        await stream.writeSSE({ event: "ping", data: "{}", retry: 5000 });
        while (!closed) {
          if (queue.length === 0 && !pingDue) {
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
            continue;
          }
          const event = queue.shift();
          if (event) {
            await stream.writeSSE({ event: "job", id: event.id, data: JSON.stringify(event) });
          } else if (pingDue) {
            pingDue = false;
            await stream.writeSSE({ event: "ping", data: "{}" });
          }
        }
      } finally {
        unsubscribe();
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
      "Server-sent events (`text/event-stream`, D-145). `event: job` carries a job change as JSON: `id`, `type`, `status`, `progress`, `createdBy`, `layerId`, `uploadId`, `finishedAt`. It is sent for every new job and every change of status, progress, error or end time. Admins receive every job; other users only the jobs they started. `event: ping` is sent every 25 seconds. The server ends a stream after 15 minutes; browsers reconnect after the `retry` of 5 seconds, and the session is checked again. Changes made while no stream is open are not replayed: read `GET /api/jobs` for the current state.",
    auth: "user",
    internal: true,
    responses: {
      200: {
        description: "The event stream; it stays open.",
        contentType: "text/event-stream",
      },
    },
  },
];
