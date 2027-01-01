/**
 * What only the database knows, asked for at each scrape (D-183): one short
 * query per source, each with a time limit. A source that fails is left out and
 * said so in `karta_metrics_source_up`; the rest of the scrape goes on.
 */
import { type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { MAX_FAILURES } from "../schedules/state.js";
import { storageUse } from "../stats/storage.js";
import type { Family } from "./text.js";

/** For the query itself, and for it with the wait for a connection. */
const STATEMENT_TIMEOUT_MS = 2_000;
const SOURCE_TIMEOUT_MS = 3_000;

interface Source {
  name: string;
  read(): Promise<Family[]>;
}

const count = (value: unknown) => Number(value ?? 0);

/** One query, given up by PostgreSQL itself after the limit. */
async function query(db: Db, text: SQL): Promise<Record<string, unknown>[]> {
  return db.transaction(async (tx) => {
    await tx.execute(sql.raw(`set local statement_timeout = ${STATEMENT_TIMEOUT_MS}`));
    return (await tx.execute(text)).rows;
  });
}

/**
 * How long what the installation stores is kept between scrapes (D-263). Its sums read
 * whole tables, so a scrape every 15 seconds must not start them each time.
 */
const STORAGE_REFRESH_MS = 60_000;

/** The last answer, for so long. A failure is not kept: the next scrape asks again. */
function kept<T>(read: () => Promise<T>, ms: number): () => Promise<T> {
  let last: { at: number; value: T } | undefined;
  return async () => {
    if (last && Date.now() - last.at < ms) return last.value;
    const value = await read();
    last = { at: Date.now(), value };
    return value;
  };
}

export interface DatabaseSourceOptions {
  /** KARTA_STORAGE_MAX_BYTES (D-263); undefined: no limit. */
  storageMaxBytes?: number | undefined;
  storageRefreshMs?: number | undefined;
}

/**
 * The jobs, schedules, background work, webhooks and what is stored: the same numbers
 * from every replica that asks.
 */
export function databaseSources(db: Db, options: DatabaseSourceOptions = {}): Source[] {
  const readStorage = kept(
    () =>
      db.transaction(async (tx) => {
        await tx.execute(sql.raw(`set local statement_timeout = ${STATEMENT_TIMEOUT_MS}`));
        return storageUse(tx);
      }),
    options.storageRefreshMs ?? STORAGE_REFRESH_MS,
  );
  return [
    {
      name: "jobs",
      read: async () => [
        {
          name: "karta_jobs",
          help: "Jobs on record, by type and state. The same on every replica.",
          type: "gauge",
          samples: (
            await query(
              db,
              sql`select type, status::text as state, count(*)::int as n from karta.jobs
                  group by type, status order by type, status`,
            )
          ).map((r) => ({
            labels: { type: String(r.type), state: String(r.state) },
            value: count(r.n),
          })),
        },
      ],
    },
    {
      name: "schedules",
      read: async () => {
        const [row] = await query(
          db,
          sql`select
                count(*) filter (where enabled and failures = 0)::int as ok,
                count(*) filter (where enabled and failures > 0)::int as failing,
                count(*) filter (where not enabled and failures >= ${MAX_FAILURES}::integer)::int as stopped
              from karta.layer_schedules`,
        );
        return [
          {
            name: "karta_schedules",
            help: "Layer schedules by state: ok, failing (the last run failed), or stopped after too many failures. Those a person turned off are not counted.",
            type: "gauge",
            samples: ["ok", "failing", "stopped"].map((state) => ({
              labels: { state },
              value: count(row?.[state]),
            })),
          },
        ];
      },
    },
    {
      name: "background",
      read: async () => {
        const [row] = await query(
          db,
          sql`select extract(epoch from last_round_at)::float8 as at from karta.background_status`,
        );
        return [
          {
            name: "karta_background_last_round_timestamp_seconds",
            help: "When the background work last ran, in Unix time; nothing before the first time. It is written each minute: an old time means that schedules, webhooks and clean-up may stand still.",
            type: "gauge",
            samples: typeof row?.at === "number" ? [{ value: row.at }] : [],
          },
        ];
      },
    },
    {
      name: "webhooks",
      read: async () => {
        const [row] = await query(
          db,
          sql`select count(*)::int as n from karta.webhook_deliveries where status = 'pending'`,
        );
        return [
          {
            name: "karta_webhook_messages_waiting",
            help: "Webhook messages not delivered yet, those to be tried again included.",
            type: "gauge",
            samples: [{ value: count(row?.n) }],
          },
        ];
      },
    },
    {
      name: "storage",
      read: async () => {
        const use = await readStorage();
        const byKind = (bytes: Record<string, number>) =>
          Object.entries(bytes).map(([kind, value]) => ({ labels: { kind }, value }));
        return [
          {
            name: "karta_storage_limit_bytes",
            help: "KARTA_STORAGE_MAX_BYTES: the most the installation may store of what karta_storage_counted_bytes counts. Nothing without a limit.",
            type: "gauge",
            samples:
              options.storageMaxBytes === undefined ? [] : [{ value: options.storageMaxBytes }],
          },
          {
            name: "karta_storage_counted_bytes",
            help: "Exact. What counts against the storage limits, of everyone together, by kind: the files people sent that still exist, uploads under way by their announced size, and the tables of layers made from other layers. The sum over the kinds is what KARTA_STORAGE_MAX_BYTES limits. Read once a minute.",
            type: "gauge",
            samples: byKind(use.counted),
          },
          {
            name: "karta_database_size_bytes",
            help: "Exact. The size of this installation's database as PostgreSQL gives it, with indexes, the tile cache and the tables of loaded data. Read once a minute.",
            type: "gauge",
            samples: [{ value: use.database }],
          },
          {
            name: "karta_storage_objects_bytes",
            help: "An estimate. What lies in object storage as the records say, by kind; the bucket is not listed. Files without a record, parts of uploads that were not completed, thumbnails, sprites and fonts are not in it. Read once a minute.",
            type: "gauge",
            samples: byKind(use.objects),
          },
        ];
      },
    },
  ];
}

/**
 * Reads the sources side by side. One that a slow database still holds from an
 * earlier scrape is waited for, never asked twice at once.
 */
export function createSourceReader(
  sources: readonly Source[],
  options: { log: (message: string) => void; timeoutMs?: number | undefined },
): () => Promise<Family[]> {
  const running = new Map<string, Promise<Family[]>>();
  const down = new Set<string>();

  async function read(source: Source): Promise<Family[] | undefined> {
    let work = running.get(source.name);
    if (!work) {
      work = source.read().finally(() => running.delete(source.name));
      running.set(source.name, work);
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("no answer in time")),
          options.timeoutMs ?? SOURCE_TIMEOUT_MS,
        );
      });
      const families = await Promise.race([work, late]);
      down.delete(source.name);
      return families;
    } catch (e) {
      // Once per outage, not once per scrape.
      if (!down.has(source.name)) {
        options.log(`Metrics: could not read ${source.name}: ${reason(e)}`);
      }
      down.add(source.name);
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  return async () => {
    const results = await Promise.all(sources.map(read));
    return [
      ...results.flatMap((families) => families ?? []),
      {
        name: "karta_metrics_source_up",
        help: "Whether this scrape could read a source of numbers from the database.",
        type: "gauge",
        samples: sources.map(({ name }, i) => ({
          labels: { source: name },
          value: results[i] ? 1 : 0,
        })),
      },
    ];
  };
}

/** The driver's message, not drizzle's, which repeats the query. */
function reason(e: unknown): string {
  let last = e;
  while (last instanceof Error && last.cause) last = last.cause;
  return last instanceof Error ? last.message : String(last);
}
