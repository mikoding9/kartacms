/**
 * Hears when a map draft changes (D-207): one EventSource to its stream. When
 * the browser gives up on it, it is opened again after a growing delay. A page
 * nobody looks at lets go of it, as browsers open few connections to a server
 * without HTTPS; when it is opened again it says the version first, so
 * nothing is missed.
 */
import type { MapView } from "../api/types.ts";

export interface DraftStreamHandlers {
  /** At the start, and after every change. */
  onVersion: (version: number) => void;
  onCamera: (view: MapView) => void;
  /** The draft is gone, or the person may no longer see it. */
  onGone: () => void;
  onConnected: (connected: boolean) => void;
}

/** A page that is hidden keeps its stream this long. */
export const HIDDEN_MS = 10_000;

const parse = (event: Event): unknown => {
  try {
    return JSON.parse((event as MessageEvent<string>).data);
  } catch {
    return null;
  }
};

/** Listens until the returned function is called. */
export function openDraftStream(id: string, handlers: DraftStreamHandlers): () => void {
  let source: EventSource | null = null;
  let stopped = false;
  let attempt = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let hidden: ReturnType<typeof setTimeout> | undefined;

  const close = () => {
    clearTimeout(retry);
    source?.close();
    source = null;
  };
  const open = () => {
    clearTimeout(retry);
    if (source || stopped || typeof EventSource === "undefined") return;
    const next = new EventSource(`/api/map-drafts/${encodeURIComponent(id)}/events`);
    source = next;
    next.onopen = () => {
      attempt = 0;
      handlers.onConnected(true);
    };
    next.addEventListener("draft", (event) => {
      const data = parse(event) as { version?: unknown } | null;
      if (typeof data?.version === "number") handlers.onVersion(data.version);
    });
    next.addEventListener("camera", (event) => {
      const data = parse(event) as MapView | null;
      if (data && Array.isArray(data.center)) handlers.onCamera(data);
    });
    next.addEventListener("gone", () => handlers.onGone());
    next.onerror = () => {
      handlers.onConnected(false);
      // CONNECTING: the browser tries again by itself.
      if (next.readyState !== EventSource.CLOSED || source !== next) return;
      source = null;
      retry = setTimeout(open, Math.min(30_000, 1000 * 2 ** attempt));
      attempt += 1;
    };
  };
  const onVisibility = () => {
    clearTimeout(hidden);
    if (document.visibilityState === "hidden") hidden = setTimeout(close, HIDDEN_MS);
    else open();
  };
  const onShow = (event: PageTransitionEvent) => event.persisted && open();

  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pagehide", close);
  window.addEventListener("pageshow", onShow);
  open();
  return () => {
    stopped = true;
    clearTimeout(hidden);
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pagehide", close);
    window.removeEventListener("pageshow", onShow);
    close();
  };
}
