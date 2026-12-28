/**
 * Turns for work that many people ask for (D-223): at most `slots` at a time,
 * and the rest waits, shared fairly between the addresses that ask. One address
 * can neither hold every slot nor fill the queue, and each gets its next turn
 * after the others had one.
 */

/** Too much is asked for just now: answered 503 with Retry-After. */
export class TooBusyError extends Error {
  constructor() {
    super("Too many requests are waiting for the database.");
  }
}

/** Whoever asked has gone; nobody reads the answer. */
export class ClientGoneError extends Error {
  constructor() {
    super("The client closed the connection.");
  }
}

export type QueueRejection = "full" | "client_limit" | "timeout" | "cancelled";

export interface FairQueueObserver {
  waited(seconds: number): void;
  rejected(reason: QueueRejection): void;
}

export interface FairQueueOptions {
  slots: number;
  /** Slots one address may hold; all but one by default, where there are two or more. */
  slotsEach?: number | undefined;
  /** How many may wait, in all and of one address. */
  waiting?: number | undefined;
  waitingEach?: number | undefined;
  /** The longest anyone waits. */
  maxWaitMs: number;
  observer?: FairQueueObserver | undefined;
}

interface Waiter {
  start: () => void;
}

interface Lane {
  running: number;
  waiting: Waiter[];
}

export class FairQueue {
  /** By address; whoever begins or ends a turn goes to the end. */
  private readonly lanes = new Map<string, Lane>();
  private readonly slots: number;
  private readonly slotsEach: number;
  private readonly most: number;
  private readonly mostEach: number;
  private readonly maxWaitMs: number;
  private readonly observer: FairQueueObserver | undefined;
  private running = 0;
  private queued = 0;

  constructor(options: FairQueueOptions) {
    this.slots = options.slots;
    this.slotsEach = options.slotsEach ?? Math.max(1, options.slots - 1);
    this.most = options.waiting ?? 2000;
    this.mostEach = options.waitingEach ?? 500;
    this.maxWaitMs = options.maxWaitMs;
    this.observer = options.observer;
  }

  /** Those that wait, for metrics. */
  get waiting(): number {
    return this.queued;
  }

  /**
   * Resolves with the function that gives the slot back. Rejects with
   * TooBusyError, or with ClientGoneError once `signal` has aborted.
   */
  enter(address: string, signal?: AbortSignal | undefined): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(new ClientGoneError());
    const lane = this.lanes.get(address) ?? { running: 0, waiting: [] };
    if (this.running < this.slots && lane.running < this.slotsEach) {
      return Promise.resolve(this.take(address, lane));
    }
    const full = this.queued >= this.most;
    if (full || lane.waiting.length >= this.mostEach) {
      this.observer?.rejected(full ? "full" : "client_limit");
      return Promise.reject(new TooBusyError());
    }
    const observer = this.observer;
    const queuedAt = observer ? performance.now() : 0;
    this.lanes.set(address, lane);
    return new Promise((resolve, reject) => {
      const stop = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", gone);
        this.queued--;
      };
      const giveUp = (why: Error, reason: QueueRejection) => {
        stop();
        lane.waiting.splice(lane.waiting.indexOf(waiter), 1);
        this.forget(address, lane);
        observer?.rejected(reason);
        reject(why);
      };
      const waiter: Waiter = {
        start: () => {
          stop();
          observer?.waited((performance.now() - queuedAt) / 1000);
          resolve(this.take(address, lane));
        },
      };
      const gone = () => giveUp(new ClientGoneError(), "cancelled");
      const timer = setTimeout(() => giveUp(new TooBusyError(), "timeout"), this.maxWaitMs);
      signal?.addEventListener("abort", gone, { once: true });
      lane.waiting.push(waiter);
      this.queued++;
    });
  }

  private take(address: string, lane: Lane): () => void {
    this.running++;
    lane.running++;
    this.toEnd(address, lane);
    let left = false;
    return () => {
      if (left) return;
      left = true;
      this.running--;
      lane.running--;
      this.toEnd(address, lane);
      this.forget(address, lane);
      this.next();
    };
  }

  /** The first address in line that may have one more. */
  private next(): void {
    if (this.queued === 0) return;
    for (const lane of this.lanes.values()) {
      if (lane.running >= this.slotsEach) continue;
      const waiter = lane.waiting.shift();
      if (!waiter) continue;
      waiter.start();
      return;
    }
  }

  private toEnd(address: string, lane: Lane): void {
    this.lanes.delete(address);
    this.lanes.set(address, lane);
  }

  private forget(address: string, lane: Lane): void {
    if (lane.running === 0 && lane.waiting.length === 0) this.lanes.delete(address);
  }
}
