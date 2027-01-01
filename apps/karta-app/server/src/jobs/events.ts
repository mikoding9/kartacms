import pg from "pg";
import { z } from "zod";
import { reason } from "../reason.js";

/**
 * The channel for job changes (D-145). A trigger on `karta.jobs` sends on it
 * for every new job and every change of status, progress, error or end time,
 * whether karta-app or karta-worker made it, so the notification goes out only
 * if the write commits.
 */
export const JOBS_CHANNEL = "karta_jobs";

const JobEventJson = z.object({
  id: z.string(),
  type: z.string(),
  status: z.string(),
  progress: z.number(),
  createdBy: z.string().nullable(),
  layerId: z.string().nullable(),
  uploadId: z.string().nullable(),
  finishedAt: z.string().nullable(),
});

/** One job change, as `GET /api/events` passes it on: what the trigger sends, and `routine`. */
export type JobEvent = z.infer<typeof JobEventJson> & {
  /** It went well and isn't news (`isRoutine`). */
  routine: boolean;
};

/**
 * Not news when it went well, even to the person who started it. One
 * `attachment_process` runs for each photo or PDF (D-186), and the feature's form
 * says how each file is doing.
 */
export const QUIET_JOB_TYPES = [
  "attachment_process",
  // The tidying after a layer or a person was deleted, which was itself confirmed (D-198).
  "drop_uploaded_table",
] as const;
/**
 * The look into a zip of photos (D-190). Its preview waits for an answer, so it
 * is news to the person who sent the zip, and to nobody else.
 */
export const OWN_NEWS_JOB_TYPE = "attachment_import_read";

/**
 * Work that went well and that nobody needs to hear of: what nobody started, such
 * as a schedule's (D-176), and the quiet types above. `routine=false` of
 * `GET /api/jobs` leaves out the same jobs, in SQL (service.ts). `viewer`: whose
 * news it would be; by default who started the job.
 */
export const isRoutine = (
  job: Pick<JobEvent, "type" | "status" | "createdBy">,
  viewer: string | null = job.createdBy,
): boolean =>
  job.status === "succeeded" &&
  (job.createdBy === null ||
    (QUIET_JOB_TYPES as readonly string[]).includes(job.type) ||
    (job.type === OWN_NEWS_JOB_TYPE && job.createdBy !== viewer));

/** A payload from the channel, or undefined when it is not one (never thrown). */
export function parseJobEvent(payload: string | undefined): JobEvent | undefined {
  if (!payload) return undefined;
  try {
    const parsed = JobEventJson.safeParse(JSON.parse(payload));
    if (!parsed.success) return undefined;
    // Only the documented keys go on, whatever else the trigger may add later.
    const { id, type, status, progress, createdBy, layerId, uploadId, finishedAt } = parsed.data;
    const routine = isRoutine(parsed.data);
    return { id, type, status, progress, createdBy, layerId, uploadId, finishedAt, routine };
  } catch {
    return undefined;
  }
}

/** What the events route needs: a way to hear job changes. */
export interface JobEventSource {
  /** Calls `listener` for each change until the returned function is called. */
  subscribe(listener: (event: JobEvent) => void): () => void;
  /** Whether job changes reach this process now; without it they don't. */
  readonly listening?: boolean | undefined;
  /** Calls `listener` whenever `listening` has changed, until the returned function is called. */
  onListening?(listener: () => void): () => void;
  /** Aborted when this process stops: an open stream would hold it up. */
  readonly stopping?: AbortSignal | undefined;
}

export interface JobEventHubOptions {
  /** Direct connection for LISTEN; without one the hub stays silent (tests, the tiles role). */
  listenUrl?: string | undefined;
  /** Other channels to hear on the same connection: channel → what takes its payloads. */
  also?: Record<string, (payload: string | undefined) => void> | undefined;
  /** Called when the connection is back after a break, in which messages were lost. */
  onReconnect?: (() => void) | undefined;
  log?: ((message: string) => void) | undefined;
}

/**
 * Job changes for the signed-in panel (D-145): one LISTEN connection per process,
 * fanned out to every open `GET /api/events` stream. A lost connection is
 * reconnected with backoff. Changes sent while it was down are lost, so the open
 * streams are told of the break and of its end (`onListening`, D-276).
 */
export class JobEventHub implements JobEventSource {
  private readonly listeners = new Set<(event: JobEvent) => void>();
  private readonly stateListeners = new Set<() => void>();
  private listener: pg.Client | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private reconnectDelayMs = 500;
  private readonly stopController = new AbortController();
  private readonly log: (message: string) => void;

  constructor(private readonly options: JobEventHubOptions = {}) {
    this.log = options.log ?? (() => {});
  }

  /** Starts listening. A failed first connection does not stop the app: it is retried. */
  async start(): Promise<void> {
    if (!this.options.listenUrl) return;
    try {
      await this.connect();
    } catch (e) {
      this.log(`Job events listener failed to connect (${reason(e)}); retrying.`);
      this.scheduleReconnect();
    }
  }

  async stop(): Promise<void> {
    this.stopController.abort();
    clearTimeout(this.reconnectTimer);
    const listener = this.listener;
    // Nobody is told: the streams end with this process.
    this.listener = undefined;
    await listener?.end().catch(() => {});
  }

  get stopping(): AbortSignal {
    return this.stopController.signal;
  }

  /** True while the LISTEN connection is up. */
  get listening(): boolean {
    return this.listener !== undefined;
  }

  subscribe(listener: (event: JobEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onListening(listener: () => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  private listenTo(client: pg.Client | undefined): void {
    this.listener = client;
    for (const listener of this.stateListeners) listener();
  }

  /** Passes a change to every subscriber; one that throws does not stop the others. */
  publish(event: JobEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (e) {
        this.log(`A job events subscriber failed: ${reason(e)}`);
      }
    }
  }

  private async connect(): Promise<void> {
    const client = new pg.Client({
      connectionString: this.options.listenUrl,
      application_name: "karta-app job events listener",
      keepAlive: true,
    });
    const lost = (reason: string) => {
      if (this.listener !== client) return;
      this.listenTo(undefined);
      client.end().catch(() => {});
      this.log(`Job events listener lost (${reason}); reconnecting.`);
      this.scheduleReconnect();
    };
    client.on("notification", (msg) => {
      if (msg.channel !== JOBS_CHANNEL) {
        this.options.also?.[msg.channel]?.(msg.payload);
        return;
      }
      const event = parseJobEvent(msg.payload);
      if (event) this.publish(event);
    });
    client.on("error", (e) => lost(e.message));
    client.on("end", () => lost("connection ended"));
    try {
      await client.connect();
      for (const channel of [JOBS_CHANNEL, ...Object.keys(this.options.also ?? {})]) {
        await client.query(`listen ${channel}`);
      }
    } catch (e) {
      await client.end().catch(() => {});
      throw e;
    }
    this.listenTo(client);
    this.reconnectDelayMs = 500;
  }

  private scheduleReconnect(): void {
    if (this.stopping.aborted) return;
    this.reconnectTimer = setTimeout(async () => {
      try {
        await this.connect();
        this.log("Job events listener reconnected.");
        this.options.onReconnect?.();
      } catch {
        this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 30_000);
        this.scheduleReconnect();
      }
    }, this.reconnectDelayMs);
    this.reconnectTimer.unref();
  }
}
