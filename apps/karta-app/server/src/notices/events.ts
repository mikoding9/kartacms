import type { BackgroundStatusService } from "../background/status.js";

/** The channel on which the triggers of migration 0074 say what the bell should ask for again. */
export const NOTICES_CHANNEL = "karta_notices";

/** What the bell shows besides jobs: failed schedules, webhooks turned off, work that stands still. */
export const NOTICE_KINDS = ["schedules", "webhooks", "background"] as const;
export type NoticeKind = (typeof NOTICE_KINDS)[number];

/** What the events route needs. */
export interface NoticeSource {
  /** Calls `listener` when one of `kinds` may have changed, until the returned function is called. */
  subscribe(kinds: readonly NoticeKind[], listener: (kind: NoticeKind) => void): () => void;
}

export interface NoticeEventsOptions {
  background: Pick<BackgroundStatusService, "get">;
  /** How often the background work is looked at while somebody would be told. */
  checkMs?: number | undefined;
}

/**
 * Tells the open panels that one of the bell's lists may have changed (D-278). It never
 * says how: the panel asks as usual, and each route checks who may see what.
 *
 * Background work that stopped can't announce it. So each replica looks once a minute,
 * for all its open panels together, and only while an admin has one open.
 */
export class NoticeEvents implements NoticeSource {
  private readonly listeners = new Map<(kind: NoticeKind) => void, readonly NoticeKind[]>();
  private timer: NodeJS.Timeout | undefined;
  /** What the last look found; undefined before the first. */
  private last: string | undefined;

  constructor(private readonly options: NoticeEventsOptions) {}

  subscribe(kinds: readonly NoticeKind[], listener: (kind: NoticeKind) => void): () => void {
    this.listeners.set(listener, kinds);
    this.watch();
    return () => {
      this.listeners.delete(listener);
      this.watch();
    };
  }

  /** A payload of the channel. */
  receive(payload: string | undefined): void {
    const kind = NOTICE_KINDS.find((known) => known === payload);
    if (kind) this.publish(kind);
  }

  private publish(kind: NoticeKind): void {
    for (const [listener, kinds] of [...this.listeners]) if (kinds.includes(kind)) listener(kind);
  }

  private watch(): void {
    const wanted = [...this.listeners.values()].some((kinds) => kinds.includes("background"));
    if (wanted === (this.timer !== undefined)) return;
    clearInterval(this.timer);
    this.timer = undefined;
    this.last = undefined;
    if (!wanted) return;
    this.timer = setInterval(() => void this.look(), this.options.checkMs ?? 60_000);
    this.timer.unref();
    void this.look();
  }

  private async look(): Promise<void> {
    const timer = this.timer;
    try {
      const { stalled, workerStalled } = await this.options.background.get();
      if (timer !== this.timer) return;
      const before = this.last;
      this.last = `${stalled} ${workerStalled}`;
      if (before !== undefined && before !== this.last) this.publish("background");
    } catch {
      // The database is away: the next look tells.
    }
  }
}
