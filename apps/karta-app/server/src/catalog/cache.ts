import { type RowRule, validateRowRule } from "@karta/job-types/row-rule";
import { and, asc, desc, eq, getTableColumns, isNotNull, isNull, or } from "drizzle-orm";
import pg from "pg";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { LayerStyleSpec } from "../registry/starting-styles.js";
import { RemoteOptions, type RemoteProtocol } from "../remote/options.js";
import type { Basemap } from "../styles/types.js";
import { CATALOG_CHANNEL } from "./notify.js";

/**
 * Columns the tile path never reads: catalogue metadata and thumbnails
 * (D-122, D-123). The catalogue reads them from the database.
 */
const CATALOGUE_ONLY = ["keywords", "contact", "thumbnailId", "thumbnailType"] as const;

/**
 * What the tile path needs to know about a layer. The revision is left out on
 * purpose: where correctness depends on it, it is read in the same SQL
 * statement as the tile (D-044), never from this cache.
 */
export type CachedLayer = Omit<
  typeof schema.layers.$inferSelect,
  "revision" | (typeof CATALOGUE_ONLY)[number]
> & {
  /**
   * A published layer's current build (D-078, D-079), from the same load: the
   * tile path reads the file without a lookup. Absent for other modes.
   */
  build?: CachedBuild | undefined;
  /**
   * A remote layer's source (D-091), from its `remote_sources` row. Never the
   * secret: its ciphertext is in `CatalogSnapshot.remoteSecrets` (D-093).
   */
  remote?: CachedRemote | undefined;
};

/** A remote layer's source as the tile path and the styles need it (D-091, D-092). */
export interface CachedRemote {
  protocol: RemoteProtocol;
  /** The address as entered: the TileJSON or PMTiles URL unproxied styles point at. */
  url: string;
  /** Tiles ({z}/{x}/{y}, {-y}, {bbox-epsg-3857}), or the PMTiles file URL. */
  urlTemplate: string;
  options: RemoteOptions;
  proxy: boolean;
  headerRules: readonly schema.RemoteRule[];
  queryRules: readonly schema.RemoteRule[];
  hasSecret: boolean;
}

/** The build a published layer serves (D-079). */
export interface CachedBuild {
  id: string;
  /**
   * Relative to the storage prefix: builds/<layer id>/<build id>.pmtiles, or
   * for a raster build the COG, builds/<layer id>/<build id>.tif (D-102).
   */
  storageKey: string;
  format: "pmtiles" | "cog";
  minZoom: number;
  maxZoom: number;
  /** [west, south, east, north] in WGS84, from the file's header; null if unknown. */
  bounds: [number, number, number, number] | null;
  /** A raster build's display tiles, builds/<layer id>/<build id>.pmtiles (D-102). */
  tilesKey?: string | null | undefined;
  /** A raster build's tiles: imagery, or values encoded as raster-dem (D-103). */
  tileEncoding?: "image" | "dem" | null | undefined;
  /** dem only: value = code * scale + offset, code 0 is nodata (D-103). */
  encoding?: schema.DemEncoding | null | undefined;
}

/** One stored style of a layer (D-062). */
export interface CachedStyle {
  id: string;
  name: string;
  spec: LayerStyleSpec;
}

/** A sprite set with a build (D-063): its sheets are under `storagePrefix`. */
export interface CachedSpriteSet {
  id: string;
  slug: string;
  revision: number;
  storagePrefix: string;
}

/** An uploaded font that is ready (D-064): `<storagePrefix>/<range>.pbf`. */
export interface CachedFont {
  name: string;
  storagePrefix: string;
}

/** One layer of a map, in drawing order (D-068). */
export interface CachedMapLayer {
  layerId: string;
  /** Null: the layer's default style. */
  styleId: string | null;
  visible: boolean;
  opacity: number;
}

/** A map and its layers, bottom first (D-026, D-068). */
export interface CachedMap {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  /** Null: the instance default, unless noBasemap. */
  basemapId: string | null;
  noBasemap: boolean;
  visibility: "public" | "private";
  /** Null: fit to the layers. */
  view: schema.MapView | null;
  /** The user who made it; null once that user is deleted (D-085). */
  ownerId: string | null;
  layers: readonly CachedMapLayer[];
  /**
   * The roles it is shared with (D-133): role id → `grants`, true when an admin
   * shared it, so the role reads the map's layers it has no permission on.
   */
  roles: ReadonlyMap<string, boolean>;
}

/**
 * An API key that is not revoked (D-072), with its user's admin flag and status
 * from the same load, so the tile path resolves keys without a lookup (D-044).
 */
export interface CachedApiKey {
  id: string;
  kind: "map" | "personal";
  /** Map keys only. */
  mapId: string | null;
  /** Null once the user is deleted: a personal key then reads nothing. */
  userId: string | null;
  /** The user's role: a personal key reads as it (D-085). Null once the user is deleted. */
  userRoleId: string | null;
  userIsAdmin: boolean;
  userActive: boolean;
  expiresAt: Date | null;
  /** Always null here: revoked keys are left out of the snapshot. */
  revokedAt: Date | null;
}

/**
 * A role's read permission on a layer (D-083). `rowFilter` is the row rule
 * (D-084), null for the whole layer, or "invalid" when the stored rule no
 * longer checks against the layer's attributes: that denies (fail closed).
 * `export` is true when the role also has the export permission (D-099), and
 * `write` when it has the write permission (D-125); an export or write row
 * without a read row means nothing, so it is not kept.
 */
export interface CachedPermission {
  id: string;
  rowFilter: RowRule | null | "invalid";
  export: boolean;
  write: boolean;
}

export interface CatalogSnapshot {
  layersById: ReadonlyMap<string, CachedLayer>;
  layersBySlug: ReadonlyMap<string, CachedLayer>;
  /** Each layer's default style (D-027), by layer id. */
  defaultStyles: ReadonlyMap<string, LayerStyleSpec>;
  /** All styles of each layer, by layer id: the default first, then by name. */
  stylesByLayer: ReadonlyMap<string, readonly CachedStyle[]>;
  /** All basemaps, the default first (D-046). */
  basemaps: readonly Basemap[];
  /** Sprite sets that have a build, by slug. */
  spriteSets: readonly CachedSpriteSet[];
  /** Uploaded fonts that are ready, by name. The bundled fonts are on disk. */
  fonts: readonly CachedFont[];
  mapsById: ReadonlyMap<string, CachedMap>;
  mapsBySlug: ReadonlyMap<string, CachedMap>;
  /** Keys that are not revoked, by the hex SHA-256 of the whole key (D-072). */
  apiKeysByHash: ReadonlyMap<string, CachedApiKey>;
  /** Read permissions of non-admin roles, with export and write: role id → layer id → permission (D-083, D-099, D-125). */
  permissionsByRole: ReadonlyMap<string, ReadonlyMap<string, CachedPermission>>;
  /**
   * The encrypted secret of each proxied remote layer that has one, by layer
   * id (D-093). Only the proxy reads it; nothing serialises it.
   */
  remoteSecrets: ReadonlyMap<string, Buffer>;
}

/** Four finite numbers, else null. */
function buildBounds(value: number[] | null): CachedBuild["bounds"] {
  if (value?.length !== 4 || !value.every(Number.isFinite)) return null;
  const [w = 0, s = 0, e = 0, n = 0] = value;
  return [w, s, e, n];
}

/**
 * The permissions by role, each stored rule checked again against its layer's
 * current attributes: a re-ingest may have dropped an attribute a rule tests.
 * Such a rule becomes "invalid", which denies (D-086: fail closed).
 */
export function permissionsByRole(
  rows: readonly {
    id: string;
    roleId: string;
    layerId: string;
    rowFilter: unknown;
    /** Read when absent. */
    action?: "read" | "export" | "write";
  }[],
  layersById: ReadonlyMap<string, Pick<CachedLayer, "attributes">>,
  log: (message: string) => void = (m) => console.warn(`[karta-app] ${m}`),
): Map<string, Map<string, CachedPermission>> {
  const byRole = new Map<string, Map<string, CachedPermission>>();
  // Export and write rows only mark the read row of the same role and layer (D-099, D-125).
  const marked = (action: "export" | "write") =>
    new Set(rows.filter((p) => p.action === action).map((p) => `${p.roleId}/${p.layerId}`));
  const exports = marked("export");
  const writes = marked("write");
  for (const p of rows) {
    if (p.action === "export" || p.action === "write") continue;
    const layer = layersById.get(p.layerId);
    if (!layer) continue; // Not served by the tile path.
    let rowFilter: CachedPermission["rowFilter"] = null;
    if (p.rowFilter !== null && p.rowFilter !== undefined) {
      let check: ReturnType<typeof validateRowRule>;
      try {
        check = validateRowRule(p.rowFilter, layer.attributes);
      } catch (e) {
        // A validator bug must cost this permission only, never the whole catalog (D-113).
        check = {
          ok: false,
          errors: [{ path: "", message: `could not be checked: ${String(e)}` }],
        };
      }
      if (check.ok) rowFilter = check.rule;
      else {
        rowFilter = "invalid";
        log(
          `Permission ${p.id}: the row rule no longer fits layer ${p.layerId} ` +
            `(${check.errors[0]?.path || "rule"} ${check.errors[0]?.message ?? ""}); the role reads nothing of it.`,
        );
      }
    }
    const forRole = byRole.get(p.roleId) ?? new Map<string, CachedPermission>();
    forRole.set(p.layerId, {
      id: p.id,
      rowFilter,
      export: exports.has(`${p.roleId}/${p.layerId}`),
      write: writes.has(`${p.roleId}/${p.layerId}`),
    });
    byRole.set(p.roleId, forRole);
  }
  return byRole;
}

/** Reads the whole catalog. It is small: one row per layer, role and map. */
export async function loadCatalog(
  db: Db,
  log: (message: string) => void = (m) => console.warn(`[karta-app] ${m}`),
): Promise<CatalogSnapshot> {
  const {
    revision: _,
    keywords: _k,
    contact: _c,
    thumbnailId: _t,
    thumbnailType: _tt,
    ...columns
  } = getTableColumns(schema.layers);
  // Vector layers, remote layers of either kind (D-091) and uploaded rasters
  // (D-105). Raster layers from a table do not exist.
  const served = or(
    eq(schema.layers.kind, "vector"),
    eq(schema.layers.sourceType, "remote"),
    eq(schema.layers.sourceType, "upload"),
  );
  const layerRows = await db.select(columns).from(schema.layers).where(served);
  // Each published layer's current build, joined through its pointer (D-079):
  // a vector PMTiles, or a raster COG with its display tiles (D-102).
  const buildRows = await db
    .select({
      id: schema.builds.id,
      storageKey: schema.builds.storageKey,
      format: schema.builds.format,
      minZoom: schema.builds.minZoom,
      maxZoom: schema.builds.maxZoom,
      bounds: schema.builds.bounds,
      tilesKey: schema.builds.tilesKey,
      tileEncoding: schema.builds.tileEncoding,
      encoding: schema.builds.encoding,
    })
    .from(schema.builds)
    .innerJoin(schema.layers, eq(schema.layers.currentBuildId, schema.builds.id));
  const buildsById = new Map<string, CachedBuild>(
    buildRows.map(({ tilesKey, tileEncoding, encoding, ...b }) => [
      b.id,
      {
        ...b,
        bounds: buildBounds(b.bounds),
        // Raster builds only (D-102); vector builds carry none of it.
        ...(b.format === "cog" ? { tilesKey, tileEncoding, encoding } : {}),
      },
    ]),
  );
  const remoteRows = await db.select().from(schema.remoteSources);
  const remotes = new Map(remoteRows.map((r) => [r.layerId, r]));
  const remoteSecrets = new Map<string, Buffer>();
  const rows: CachedLayer[] = layerRows.flatMap((l): CachedLayer[] => {
    if (l.sourceType === "remote") {
      const r = remotes.get(l.id);
      const options = RemoteOptions.safeParse(r?.options ?? {});
      if (!r || !options.success) {
        // Fail closed: a remote layer without a usable source is not served.
        log(`Remote layer ${l.id} has no usable source settings; it is not served.`);
        return [];
      }
      if (r.proxy && r.secretCiphertext) remoteSecrets.set(l.id, r.secretCiphertext);
      const remote: CachedRemote = {
        protocol: r.protocol,
        url: r.url,
        urlTemplate: r.urlTemplate,
        options: options.data,
        proxy: r.proxy,
        headerRules: r.proxy ? r.headerRules : [],
        queryRules: r.proxy ? r.queryRules : [],
        hasSecret: r.proxy && r.secretCiphertext !== null,
      };
      return [{ ...l, remote }];
    }
    const build = l.currentBuildId ? buildsById.get(l.currentBuildId) : undefined;
    // Fail closed: a raster is served only from its build's display tiles (D-102).
    if (l.kind === "raster" && (build?.format !== "cog" || !build.tilesKey)) {
      log(`Raster layer ${l.id} has no usable build; it is not served.`);
      return [];
    }
    return [build ? { ...l, build } : l];
  });
  const servedIds = new Set(rows.map((l) => l.id));
  const styles = await db
    .select({
      id: schema.styles.id,
      layerId: schema.styles.layerId,
      name: schema.styles.name,
      spec: schema.styles.spec,
      defaultStyleId: schema.layers.defaultStyleId,
    })
    .from(schema.styles)
    .innerJoin(schema.layers, eq(schema.layers.id, schema.styles.layerId))
    .where(served)
    .orderBy(asc(schema.styles.name), asc(schema.styles.id));
  const defaultStyles = new Map<string, LayerStyleSpec>();
  const stylesByLayer = new Map<string, CachedStyle[]>();
  for (const s of styles) {
    if (!servedIds.has(s.layerId)) continue;
    // A spec that is not a valid layer style is skipped; the style service
    // then falls back to the starting style for the geometry type.
    const parsed = LayerStyleSpec.safeParse(s.spec);
    if (!parsed.success) continue;
    const isDefault = s.id === s.defaultStyleId;
    if (isDefault) defaultStyles.set(s.layerId, parsed.data);
    const list = stylesByLayer.get(s.layerId) ?? [];
    const entry = { id: s.id, name: s.name, spec: parsed.data };
    if (isDefault) list.unshift(entry);
    else list.push(entry);
    stylesByLayer.set(s.layerId, list);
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
  const spriteSets = (
    await db
      .select({
        id: schema.spriteSets.id,
        slug: schema.spriteSets.slug,
        revision: schema.spriteSets.revision,
        storagePrefix: schema.spriteSets.storagePrefix,
      })
      .from(schema.spriteSets)
      .where(isNotNull(schema.spriteSets.storagePrefix))
      .orderBy(asc(schema.spriteSets.slug))
  ).flatMap((s) => (s.storagePrefix ? [{ ...s, storagePrefix: s.storagePrefix }] : []));
  const fonts = (
    await db
      .select({ name: schema.fonts.name, storagePrefix: schema.fonts.storagePrefix })
      .from(schema.fonts)
      .where(
        and(
          eq(schema.fonts.status, "ready"),
          isNotNull(schema.fonts.name),
          isNotNull(schema.fonts.storagePrefix),
        ),
      )
      .orderBy(asc(schema.fonts.name))
  ).flatMap((f) =>
    f.name && f.storagePrefix ? [{ name: f.name, storagePrefix: f.storagePrefix }] : [],
  );
  const mapRows = await db
    .select({
      id: schema.maps.id,
      slug: schema.maps.slug,
      title: schema.maps.title,
      description: schema.maps.description,
      basemapId: schema.maps.basemapId,
      noBasemap: schema.maps.noBasemap,
      visibility: schema.maps.visibility,
      view: schema.maps.view,
      ownerId: schema.maps.ownerId,
    })
    .from(schema.maps);
  const mapLayerRows = await db
    .select({
      mapId: schema.mapLayers.mapId,
      layerId: schema.mapLayers.layerId,
      styleId: schema.mapLayers.styleId,
      visible: schema.mapLayers.visible,
      opacity: schema.mapLayers.opacity,
    })
    .from(schema.mapLayers)
    .orderBy(asc(schema.mapLayers.mapId), asc(schema.mapLayers.position));
  const layersOfMap = new Map<string, CachedMapLayer[]>();
  for (const { mapId, ...ml } of mapLayerRows) {
    const list = layersOfMap.get(mapId) ?? [];
    list.push(ml);
    layersOfMap.set(mapId, list);
  }
  const roleRows = await db
    .select({
      mapId: schema.mapRoles.mapId,
      roleId: schema.mapRoles.roleId,
      grants: schema.mapRoles.grants,
    })
    .from(schema.mapRoles);
  const rolesOfMap = new Map<string, Map<string, boolean>>();
  for (const r of roleRows) {
    const roles = rolesOfMap.get(r.mapId) ?? new Map<string, boolean>();
    roles.set(r.roleId, r.grants);
    rolesOfMap.set(r.mapId, roles);
  }
  const maps: CachedMap[] = mapRows.map((m) => ({
    ...m,
    layers: layersOfMap.get(m.id) ?? [],
    roles: rolesOfMap.get(m.id) ?? new Map(),
  }));
  const keyRows = await db
    .select({
      id: schema.apiKeys.id,
      kind: schema.apiKeys.kind,
      mapId: schema.apiKeys.mapId,
      userId: schema.apiKeys.userId,
      keyHash: schema.apiKeys.keyHash,
      userStatus: schema.users.status,
      userRoleId: schema.users.roleId,
      roleIsAdmin: schema.roles.isAdmin,
      expiresAt: schema.apiKeys.expiresAt,
      revokedAt: schema.apiKeys.revokedAt,
    })
    .from(schema.apiKeys)
    .leftJoin(schema.users, eq(schema.users.id, schema.apiKeys.userId))
    .leftJoin(schema.roles, eq(schema.roles.id, schema.users.roleId))
    .where(isNull(schema.apiKeys.revokedAt));
  const apiKeysByHash = new Map<string, CachedApiKey>(
    keyRows.map(({ keyHash, userStatus, roleIsAdmin, ...k }) => [
      keyHash,
      { ...k, userIsAdmin: roleIsAdmin === true, userActive: userStatus === "active" },
    ]),
  );
  const permissionRows = await db
    .select({
      id: schema.permissions.id,
      roleId: schema.permissions.roleId,
      layerId: schema.permissions.layerId,
      rowFilter: schema.permissions.rowFilter,
      action: schema.permissions.action,
    })
    .from(schema.permissions)
    .innerJoin(schema.roles, eq(schema.roles.id, schema.permissions.roleId))
    // Admin roles read, export and edit everything; a stray row for one changes nothing.
    .where(eq(schema.roles.isAdmin, false));
  const layersById = new Map(rows.map((l) => [l.id, l]));
  return {
    apiKeysByHash,
    permissionsByRole: permissionsByRole(permissionRows, layersById),
    mapsById: new Map(maps.map((m) => [m.id, m])),
    mapsBySlug: new Map(maps.map((m) => [m.slug, m])),
    layersById,
    layersBySlug: new Map(rows.map((l) => [l.slug, l])),
    defaultStyles,
    stylesByLayer,
    basemaps,
    spriteSets,
    fonts,
    remoteSecrets,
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
