import { asc, desc, eq, getTableColumns, isNotNull } from "drizzle-orm";
import pg from "pg";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { LayerStyleSpec } from "../registry/starting-styles.js";
import type { Basemap } from "../styles/types.js";
import { CATALOG_CHANNEL } from "./notify.js";

/**
 * What the tile path needs to know about a layer. The revision is left out on
 * purpose: where correctness depends on it, it is read in the same SQL
 * statement as the tile (D-044), never from this cache.
 */
export type CachedLayer = Omit<typeof schema.layers.$inferSelect, "revision">;

export interface CatalogSnapshot {
  layersById: ReadonlyMap<string, CachedLayer>;
  layersBySlug: ReadonlyMap<string, CachedLayer>;
  /** Each layer's default style (D-027), by layer id. */
  defaultStyles: ReadonlyMap<string, LayerStyleSpec>;
  /** All basemaps, the default first (D-046). */
  basemaps: readonly Basemap[];
}

/** Reads the whole catalog. It is small: one row per layer, role and map. */
export async function loadCatalog(db: Db): Promise<CatalogSnapshot> {
  const { revision: _, ...columns } = getTableColumns(schema.layers);
  const rows = await db
    .select(columns)
    .from(schema.layers)
    // Only vector layers from tables are served in Milestone 1.
    .where(eq(schema.layers.kind, "vector"));
  const styles = await db
    .select({ layerId: schema.layers.id, spec: schema.styles.spec })
    .from(schema.layers)
    .innerJoin(schema.styles, eq(schema.styles.id, schema.layers.defaultStyleId))
    .where(isNotNull(schema.layers.defaultStyleId));
  const defaultStyles = new Map<string, LayerStyleSpec>();
  for (const s of styles) {
    // A spec that is not a valid layer style is skipped; the style service
    // then falls back to the starting style for the geometry type.
    const parsed = LayerStyleSpec.safeParse(s.spec);
    if (parsed.success) defaultStyles.set(s.layerId, parsed.data);
  }
  const basemaps = await db
    .select({
      id: schema.basemaps.id,
      name: schema.basemaps.name,
      type: schema.basemaps.type,
      url: schema.basemaps.url,
      attribution: schema.basemaps.attribution,
      isDefault: schema.basemaps.isDefault,
    })
    .from(schema.basemaps)
    .orderBy(desc(schema.basemaps.isDefault), asc(schema.basemaps.name));
  return {
    layersById: new Map(rows.map((l) => [l.id, l])),
    layersBySlug: new Map(rows.map((l) => [l.slug, l])),
    defaultStyles,
    basemaps,
  };
}

export interface CatalogCacheOptions {
  load: () => Promise<CatalogSnapshot>;
  /** Direct connection for LISTEN; omit to rely on the TTL alone (tests). */
  listenUrl?: string | undefined;
  /** Safety net: a snapshot older than this is reloaded before use (D-044). */
  ttlMs: number;
  log?: (message: string) => void;
  now?: () => number;
}

/**
 * In-memory catalog for the tile path (D-044): no database round trip per
 * request for layer configuration. A NOTIFY on `karta_catalog` invalidates it;
 * the TTL bounds staleness if a notification is ever missed. Readers wait for
 * a reload only when the snapshot is invalid, which is rare and fast.
 */
export class CatalogCache {
  private snapshot: CatalogSnapshot | undefined;
  private loadedAt = Number.NEGATIVE_INFINITY;
  /** Bumped by each invalidation; a snapshot is valid if it saw the latest. */
  private generation = 0;
  private loadedGeneration = -1;
  private inflight: Promise<CatalogSnapshot> | undefined;
  private listener: pg.Client | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private reconnectDelayMs = 500;
  private stopped = false;
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  constructor(private readonly options: CatalogCacheOptions) {
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => {});
  }

  /** Starts listening, then loads the first snapshot. */
  async start(): Promise<void> {
    if (this.options.listenUrl) await this.connectListener();
    await this.reload();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    const listener = this.listener;
    this.listener = undefined;
    await listener?.end().catch(() => {});
  }

  /** True while the LISTEN connection is up. */
  get listening(): boolean {
    return this.listener !== undefined;
  }

  /** Marks the snapshot stale and reloads it in the background. */
  invalidate(): void {
    this.generation++;
    this.reload().catch((e: unknown) =>
      this.log(`Catalog reload failed: ${e instanceof Error ? e.message : String(e)}`),
    );
  }

  async layerBySlug(slug: string): Promise<CachedLayer | undefined> {
    return (await this.current()).layersBySlug.get(slug);
  }

  async layerById(id: string): Promise<CachedLayer | undefined> {
    return (await this.current()).layersById.get(id);
  }

  /** The snapshot, reloaded first only if it is invalidated or past its TTL. */
  async current(): Promise<CatalogSnapshot> {
    const fresh =
      this.snapshot &&
      this.loadedGeneration === this.generation &&
      this.now() - this.loadedAt < this.options.ttlMs;
    return fresh && this.snapshot ? this.snapshot : this.reload();
  }

  /**
   * One load at a time. A notification that arrives during a load may describe
   * a write the load did not see, so the load repeats until it has caught up.
   */
  private reload(): Promise<CatalogSnapshot> {
    this.inflight ??= (async () => {
      try {
        let snapshot: CatalogSnapshot;
        do {
          const generation = this.generation;
          const startedAt = this.now(); // Age counts from before the read.
          snapshot = await this.options.load();
          this.snapshot = snapshot;
          this.loadedAt = startedAt;
          this.loadedGeneration = generation;
        } while (this.loadedGeneration !== this.generation);
        return snapshot;
      } finally {
        this.inflight = undefined;
      }
    })();
    return this.inflight;
  }

  private async connectListener(): Promise<void> {
    const client = new pg.Client({
      connectionString: this.options.listenUrl,
      application_name: "karta-app catalog listener",
      keepAlive: true,
    });
    const lost = (reason: string) => {
      if (this.listener !== client) return;
      this.listener = undefined;
      client.end().catch(() => {});
      this.log(`Catalog listener lost (${reason}); reconnecting.`);
      this.scheduleReconnect();
    };
    client.on("notification", (msg) => {
      if (msg.channel === CATALOG_CHANNEL) this.invalidate();
    });
    client.on("error", (e) => lost(e.message));
    client.on("end", () => lost("connection ended"));
    try {
      await client.connect();
      await client.query(`listen ${CATALOG_CHANNEL}`);
    } catch (e) {
      await client.end().catch(() => {});
      throw e;
    }
    this.listener = client;
    this.reconnectDelayMs = 500;
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    this.reconnectTimer = setTimeout(async () => {
      try {
        await this.connectListener();
        this.log("Catalog listener reconnected.");
        // Notifications sent while disconnected are lost: reload.
        this.invalidate();
      } catch {
        this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 30_000);
        this.scheduleReconnect();
      }
    }, this.reconnectDelayMs);
    this.reconnectTimer.unref();
  }
}
