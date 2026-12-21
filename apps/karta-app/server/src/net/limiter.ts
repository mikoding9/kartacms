/**
 * Per-host concurrency for the remote-layer proxy (D-092): at most
 * `maxInFlight` requests to one upstream host, then a bounded queue whose
 * entries wait at most `queueTimeoutMs`. Beyond that, `busy`, which the proxy
 * answers with 503 so one slow upstream cannot hold every socket.
 */
import { OutboundError } from "./types.js";

export interface HostLimiterOptions {
  maxInFlight: number;
  /** Waiting requests per host beyond `maxInFlight`. */
  queue: number;
  queueTimeoutMs: number;
}

interface Waiter {
  grant: () => void;
  fail: (err: unknown) => void;
}

interface HostState {
  inFlight: number;
  waiting: Waiter[];
}

const busy = () => new OutboundError("busy", "Too many requests to this server are in progress.");

export class HostLimiter {
  private readonly hosts = new Map<string, HostState>();

  constructor(private readonly options: HostLimiterOptions) {}

  /** Requests in flight and waiting for a host, for tests and metrics. */
  stats(host: string): { inFlight: number; waiting: number } {
    const s = this.hosts.get(host);
    return { inFlight: s?.inFlight ?? 0, waiting: s?.waiting.length ?? 0 };
  }

  /**
   * Waits for a slot; resolves with its release function, to call exactly
   * once. Throws `busy` when the queue is full or the wait times out, and the
   * signal's reason when it aborts first.
   */
  acquire(host: string, signal?: AbortSignal): Promise<() => void> {
    let state = this.hosts.get(host);
    if (!state) {
      state = { inFlight: 0, waiting: [] };
      this.hosts.set(host, state);
    }
    const s = state;
    if (s.inFlight < this.options.maxInFlight) {
      s.inFlight++;
      return Promise.resolve(this.releaser(host, s));
    }
    if (s.waiting.length >= this.options.queue) return Promise.reject(busy());
    if (signal?.aborted) return Promise.reject(signal.reason);

    return new Promise((resolve, reject) => {
      const leave = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const i = s.waiting.indexOf(waiter);
        if (i >= 0) s.waiting.splice(i, 1);
        this.forget(host, s);
      };
      const waiter: Waiter = {
        // The slot is handed over by release(): inFlight stays counted.
        grant: () => {
          leave();
          resolve(this.releaser(host, s));
        },
        fail: (err) => {
          leave();
          reject(err);
        },
      };
      const timer = setTimeout(() => waiter.fail(busy()), this.options.queueTimeoutMs);
      const onAbort = () => waiter.fail(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      s.waiting.push(waiter);
    });
  }

  private releaser(host: string, s: HostState): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = s.waiting[0];
      if (next) next.grant();
      else {
        s.inFlight--;
        this.forget(host, s);
      }
    };
  }

  /** Drops an idle host's state, so the map does not grow without bound. */
  private forget(host: string, s: HostState): void {
    if (s.inFlight === 0 && s.waiting.length === 0 && this.hosts.get(host) === s) {
      this.hosts.delete(host);
    }
  }
}
