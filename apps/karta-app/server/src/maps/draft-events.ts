import { z } from "zod";

/** The channel for changes of map drafts (D-207), heard by every replica with an open preview. */
export const DRAFTS_CHANNEL = "karta_drafts";

const Camera = z.object({
  center: z.tuple([z.number(), z.number()]),
  zoom: z.number(),
  bearing: z.number(),
  pitch: z.number(),
});

const DraftEventJson = z.union([
  z.object({ draft: z.string(), camera: Camera }),
  z.object({ draft: z.string(), version: z.number() }),
]);

/** A draft has a new version, or its editor looks somewhere else. */
export type DraftEvent = z.infer<typeof DraftEventJson>;

/** What the preview's stream needs. */
export interface DraftEventSource {
  /** Calls `listener` for each event of the draft, and with null when some may have been missed. */
  subscribe(draft: string, listener: (event: DraftEvent | null) => void): () => void;
  /** Aborted when this process stops. */
  readonly stopping?: AbortSignal | undefined;
}

/** Hands the channel's messages to the open previews of each draft. */
export class DraftEvents implements DraftEventSource {
  private readonly listeners = new Map<string, Set<(event: DraftEvent | null) => void>>();

  constructor(readonly stopping?: AbortSignal | undefined) {}

  subscribe(draft: string, listener: (event: DraftEvent | null) => void): () => void {
    const set = this.listeners.get(draft) ?? new Set();
    this.listeners.set(draft, set);
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0 && this.listeners.get(draft) === set) this.listeners.delete(draft);
    };
  }

  /** A payload from the channel; anything else is ignored. */
  receive(payload: string | undefined): void {
    let event: DraftEvent;
    try {
      event = DraftEventJson.parse(JSON.parse(payload ?? ""));
    } catch {
      return;
    }
    for (const listener of this.listeners.get(event.draft) ?? []) listener(event);
  }

  /** The connection was down for a while: every preview looks for itself. */
  missed(): void {
    for (const set of this.listeners.values()) for (const listener of set) listener(null);
  }
}
