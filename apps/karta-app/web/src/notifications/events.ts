/**
 * The job event stream (D-145): one EventSource to /api/events, shared by every
 * subscriber in the tab. It opens with the first subscriber and closes with the
 * last. When the browser gives up on it (an error answer, the server gone), it
 * is opened again after a growing delay. Where EventSource does not exist (tests,
 * old browsers), nothing is opened and pages keep polling.
 *
 * An open stream is not enough to stop asking on a timer: the server says with
 * `event: live` whether it hears of job changes itself (D-276), and a stream that has
 * been silent for longer than its pings allow is opened again.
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

/** `onlyProgress`: a running job got further, and nothing else about it changed. */
type Listener = (event: JobEvent, onlyProgress: boolean) => void;

const listeners = new Set<Listener>();
const connectionListeners = new Set<() => void>();
/** What of the bell's lists, besides jobs, may have changed (D-278). */
export type NoticeKind = "schedules" | "webhooks" | "background";
const noticeListeners = new Set<(kind: NoticeKind) => void>();
let source: EventSource | null = null;
/** 0 while job changes don't reach us; else a new number each time some may have been missed. */
let live = 0;
let lives = 0;
/** The jobs that run, by id, with the progress last told. */
const running = new Map<string, number>();
let silenceTimer: ReturnType<typeof setTimeout> | undefined;
let attempt = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;

/** The delay before the next try: 1 s, 2 s, 4 s… up to a minute. */
export function retryDelay(attempts: number): number {
  return Math.min(60_000, 1000 * 2 ** attempts);
}

/** The server pings every 25 s: after this long without a word the stream is dead. */
export const SILENT_MS = 60_000;

function setLive(next: boolean) {
  if (!next && live === 0) return;
  live = next ? ++lives : 0;
  // What was told before may be out of date by now.
  running.clear();
  for (const listener of [...connectionListeners]) listener();
}

/** Notes what the event says of a running job; true when it only got further. */
function note({ id, status, progress }: JobEvent): boolean {
  const before = running.get(id);
  if (status !== "running") {
    running.delete(id);
    return false;
  }
  running.set(id, progress);
  // Going back means that the job began again.
  return before !== undefined && progress >= before;
}

/**
 * The job with the progress that events told since it was asked for (D-276); the same
 * object when they say nothing newer. Only ever a running job, and only its progress:
 * a change of status is asked for, as more changes with it.
 */
export function withToldProgress<J extends { id: string; status: JobStatus; progress: number }>(
  job: J,
): J {
  const told = job.status === "running" ? running.get(job.id) : undefined;
  return told !== undefined && told > job.progress ? { ...job, progress: told } : job;
}

function parse(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return undefined;
  }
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
  const heard = () => {
    clearTimeout(silenceTimer);
    silenceTimer = setTimeout(() => {
      close();
      if (listeners.size > 0) open();
    }, SILENT_MS);
  };
  next.onopen = () => {
    attempt = 0;
    heard();
  };
  next.addEventListener("ping", heard);
  next.addEventListener("live", (message) => {
    heard();
    const told = parse((message as MessageEvent<string>).data) as { live?: unknown } | undefined;
    setLive(told?.live === true);
  });
  next.addEventListener("job", (message) => {
    heard();
    const event = parse((message as MessageEvent<string>).data);
    if (!isJobEvent(event)) return;
    const onlyProgress = note(event);
    for (const listener of [...listeners]) listener(event, onlyProgress);
  });
  next.addEventListener("notice", (message) => {
    heard();
    const told = parse((message as MessageEvent<string>).data) as { of?: NoticeKind } | undefined;
    if (told?.of) for (const listener of [...noticeListeners]) listener(told.of);
  });
  next.onerror = () => {
    clearTimeout(silenceTimer);
    setLive(false);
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
  clearTimeout(silenceTimer);
  retryTimer = undefined;
  source?.close();
  source = null;
  attempt = 0;
  setLive(false);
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
export function useJobEvents(onEvent: Listener, enabled = true): void {
  const latest = useRef(onEvent);
  latest.current = onEvent;
  useEffect(() => {
    if (!enabled) return;
    const listener: Listener = (event, onlyProgress) => latest.current(event, onlyProgress);
    listeners.add(listener);
    open();
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) close();
    };
  }, [enabled]);
}

/** Calls `onNotice` when the server says that this list may have changed (D-278). Opens no stream itself. */
export function useNotice(kind: NoticeKind, onNotice: () => void): void {
  const latest = useRef(onNotice);
  latest.current = onNotice;
  useEffect(() => {
    const listener = (told: NoticeKind) => {
      if (told === kind) latest.current();
    };
    noticeListeners.add(listener);
    return () => {
      noticeListeners.delete(listener);
    };
  }, [kind]);
}

function subscribeConnection(listener: () => void) {
  connectionListeners.add(listener);
  return () => {
    connectionListeners.delete(listener);
  };
}

/**
 * 0 while job changes don't reach the tab, so pages poll. Otherwise a number that grows
 * each time the stream (re)connects or may have missed something: nothing is replayed,
 * so whoever shows jobs asks again when it changes.
 */
export function useJobEventsLive(): number {
  return useSyncExternalStore(
    subscribeConnection,
    () => live,
    () => 0,
  );
}

/** Closes the stream and forgets every subscriber, between tests. */
export function resetJobEventsForTests(): void {
  listeners.clear();
  close();
}

export const isJobFinished = (status: JobStatus) =>
  status === "succeeded" || status === "failed" || status === "cancelled";
