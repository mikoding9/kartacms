/**
 * The job event stream (D-145): one EventSource to /api/events, shared by every
 * subscriber in the tab. It opens with the first subscriber and closes with the
 * last. When the browser gives up on it (an error answer, the server gone), it
 * is opened again after a growing delay. Where EventSource does not exist (tests,
 * old browsers), nothing is opened and pages keep polling.
 */
import { useEffect, useRef, useSyncExternalStore } from "react";
import type { JobStatus, JobType } from "../api/types.ts";

export const EVENTS_URL = "/api/events";

/** What the server sends as `event: job` whenever a job is created or changes. */
export interface JobEvent {
  id: string;
  type: JobType;
  status: JobStatus;
  /** 0 to 1. */
  progress: number;
  createdBy: string | null;
  layerId: string | null;
  uploadId: string | null;
  finishedAt: string | null;
  /** It went well and isn't news: a schedule's work, or a photo that was processed. */
  routine: boolean;
}

type Listener = (event: JobEvent) => void;

const listeners = new Set<Listener>();
const connectionListeners = new Set<() => void>();
let source: EventSource | null = null;
let connected = false;
let attempt = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;

/** The delay before the next try: 1 s, 2 s, 4 s… up to a minute. */
export function retryDelay(attempts: number): number {
  return Math.min(60_000, 1000 * 2 ** attempts);
}

function setConnected(next: boolean) {
  if (connected === next) return;
  connected = next;
  for (const listener of connectionListeners) listener();
}

function isJobEvent(value: unknown): value is JobEvent {
  if (!value || typeof value !== "object") return false;
  const event = value as Record<string, unknown>;
  return typeof event.id === "string" && typeof event.status === "string";
}

function open() {
  if (source || typeof EventSource === "undefined") return;
  const next = new EventSource(EVENTS_URL, { withCredentials: true });
  source = next;
  next.onopen = () => {
    attempt = 0;
    setConnected(true);
  };
  next.addEventListener("job", (message) => {
    let event: unknown;
    try {
      event = JSON.parse((message as MessageEvent<string>).data);
    } catch {
      return;
    }
    if (!isJobEvent(event)) return;
    for (const listener of [...listeners]) listener(event);
  });
  next.onerror = () => {
    setConnected(false);
    // CONNECTING: the browser retries by itself. CLOSED: it gave up, so we retry.
    if (next.readyState !== EventSource.CLOSED) return;
    next.close();
    if (source !== next) return;
    source = null;
    if (listeners.size === 0) return;
    retryTimer = setTimeout(open, retryDelay(attempt));
    attempt += 1;
  };
}

function close() {
  clearTimeout(retryTimer);
  retryTimer = undefined;
  source?.close();
  source = null;
  attempt = 0;
  setConnected(false);
}

/** A tab nobody looks at keeps its stream this long. */
export const HIDDEN_MS = 10_000;
let hiddenTimer: ReturnType<typeof setTimeout> | undefined;

// Without HTTPS a browser opens six connections to a server, and each stream holds one.
// So a tab nobody looks at lets go of its stream, and so does a page that was left, which
// may live on in the back/forward cache. Pages refetch when the stream opens again.
if (typeof window !== "undefined") {
  const resume = () => {
    clearTimeout(hiddenTimer);
    if (listeners.size > 0) open();
  };
  window.addEventListener("pagehide", close);
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) resume();
  });
  document.addEventListener("visibilitychange", () => {
    clearTimeout(hiddenTimer);
    if (document.visibilityState === "hidden") hiddenTimer = setTimeout(close, HIDDEN_MS);
    else resume();
  });
}

/** Calls `onEvent` for every job event while mounted; `enabled: false` subscribes to nothing. */
export function useJobEvents(onEvent: (event: JobEvent) => void, enabled = true): void {
  const latest = useRef(onEvent);
  latest.current = onEvent;
  useEffect(() => {
    if (!enabled) return;
    const listener: Listener = (event) => latest.current(event);
    listeners.add(listener);
    open();
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) close();
    };
  }, [enabled]);
}

function subscribeConnection(listener: () => void) {
  connectionListeners.add(listener);
  return () => {
    connectionListeners.delete(listener);
  };
}

/** True while the stream is open, so pages can poll less. */
export function useEventStreamConnected(): boolean {
  return useSyncExternalStore(
    subscribeConnection,
    () => connected,
    () => false,
  );
}

/** Closes the stream and forgets every subscriber, between tests. */
export function resetJobEventsForTests(): void {
  listeners.clear();
  close();
}

export const isJobFinished = (status: JobStatus) =>
  status === "succeeded" || status === "failed" || status === "cancelled";
