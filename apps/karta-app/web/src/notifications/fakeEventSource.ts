/** A stand-in for the browser's EventSource in tests (D-145): open, send and fail it by hand. */
import { vi } from "vitest";

type Handler = (message: { data: string }) => void;

export class FakeEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static instances: FakeEventSource[] = [];

  readonly url: string;
  readonly withCredentials: boolean;
  readyState = FakeEventSource.CONNECTING;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private handlers = new Map<string, Handler[]>();

  constructor(url: string, init?: { withCredentials?: boolean }) {
    this.url = url;
    this.withCredentials = init?.withCredentials ?? false;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, handler: Handler) {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), handler]);
  }

  close() {
    this.readyState = FakeEventSource.CLOSED;
  }

  /** The server answered: the stream is open, and the server hears of job changes. */
  open() {
    this.readyState = FakeEventSource.OPEN;
    this.onopen?.();
    this.emit("live", { live: true });
  }

  /** The server ended the stream, as it does every 15 minutes: the browser connects again by itself. */
  drop() {
    this.readyState = FakeEventSource.CONNECTING;
    this.onerror?.();
  }

  /** The server sent `event: <type>` with `data` as JSON (or as given, when a string). */
  emit(type: string, data: unknown) {
    const text = typeof data === "string" ? data : JSON.stringify(data);
    for (const handler of this.handlers.get(type) ?? []) handler({ data: text });
  }

  /** The browser gave up (an error answer): CLOSED, then the error event. */
  fail() {
    this.readyState = FakeEventSource.CLOSED;
    this.onerror?.();
  }

  get closed() {
    return this.readyState === FakeEventSource.CLOSED;
  }

  /** The newest instance, the one in use. */
  static latest(): FakeEventSource {
    const last = FakeEventSource.instances[FakeEventSource.instances.length - 1];
    if (!last) throw new Error("No EventSource was opened");
    return last;
  }
}

/** Installs the fake as the global EventSource; undo with vi.unstubAllGlobals(). */
export function stubEventSource(): typeof FakeEventSource {
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  return FakeEventSource;
}

export const jobEvent = (overrides: Record<string, unknown> = {}) => ({
  id: "j1",
  type: "vector_ingest",
  status: "running",
  progress: 0.5,
  createdBy: "u1",
  layerId: null,
  uploadId: null,
  finishedAt: null,
  routine: false,
  ...overrides,
});
