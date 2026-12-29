import type { LayerInteraction, MapDesign } from "@karta/job-types/map-design";
import type { MapFilterExpression } from "@karta/job-types/map-filter";
import type { Below } from "@karta/job-types/map-scene";
import { type RowRule, validateRowRule } from "@karta/job-types/row-rule";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  getTableColumns,
  isNotNull,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { can, type UserRole } from "../auth/roles.js";
import { layersNotPlain, notPlainMessage } from "../data/plain-tables.js";
import { type Db, poolSettings } from "../db/client.js";
import * as schema from "../db/schema.js";
import { translateFilter } from "../maps/arrange.js";
import { reason } from "../reason.js";
import { hasRecipeSql } from "../recipes/made.js";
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
  /** PostgreSQL's estimate of the table's rows, for thinning (D-241); absent when it has none. */
  estimatedRows?: number | undefined;
  /** It is made from other layers (D-253), so its features can't be edited. */
  hasRecipe?: boolean | undefined;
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
  /** The table a vector build was read from (D-186); null for one from before builds said so. */
  sourceTable?: string | null | undefined;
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
  id: string;
  name: string;
  /** The uploaded file, for texts on maps' pages (D-204). */
  sourceKey: string;
  storagePrefix: string;
}

/** One layer of a map, in drawing order (D-068). */
export interface CachedMapLayer {
  layerId: string;
  /** Null: the layer's default style. */
  styleId: string | null;
  visible: boolean;
  opacity: number;
  /** One of the map's groups (D-174); absent or null: none. */
  groupId?: string | null | undefined;
  /**
   * The rows the map shows (D-175), as a rule for SQL and as the client's
   * expression; absent or null: all. "invalid" when it no longer fits the
   * layer: the map then shows none.
   */
  filter?: { rule: RowRule; expression: MapFilterExpression } | "invalid" | null | undefined;
  /** What a click and the pointer do on its features (D-206). */
  interaction?: LayerInteraction | null | undefined;
  /** The map's own style of the layer (D-205), instead of `styleId`. */
  style?: LayerStyleSpec | null | undefined;
  below?: Below | null | undefined;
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
  /** The layers a public map reads whole for everyone though they aren't public (D-170). */
  openedLayerIds: ReadonlySet<string>;
  /** Null: fit to the layers. */
  view: schema.MapView | null;
  /** The user who made it; null once that user is deleted (D-085). */
  ownerId: string | null;
  /** The owner has a personal team (D-195), so the operator's note goes on the map (D-208). */
  personal?: boolean | undefined;
  layers: readonly CachedMapLayer[];
  /** The groups its layers stand in (D-174); absent: none. */
  groups?: readonly schema.MapGroup[] | undefined;
  /** How its page looks (D-202); null or absent: as a map without a design. */
  design?: MapDesign | null | undefined;
  /**
   * The teams it is shared with (D-133): team id → the layers an admin's share
   * grants, read whole through the map (D-168); none for an owner's share.
   */
  teams: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * An API key that is not revoked (D-072), with its user's role, teams and status
 * from the same load, so the tile path resolves keys without a lookup (D-044).
 */
export interface CachedApiKey {
  id: string;
  kind: "map" | "personal";
  /** Map keys only. */
  mapId: string | null;
  /** Null once the user is deleted: a personal key then reads nothing. */
  userId: string | null;
  /** The user's role (D-165). Null once the user is deleted. */
  userRole: UserRole | null;
  /** The user's teams, sorted: a personal key reads as they do (D-085, D-166). */
  userTeamIds: readonly string[];
  userIsAdmin: boolean;
  userActive: boolean;
  expiresAt: Date | null;
  /** Always null here: revoked keys are left out of the snapshot. */
  revokedAt: Date | null;
}

/**
 * A team's read permission on a layer (D-083). `rowFilter` is the row rule
 * (D-084), null for the whole layer, or "invalid" when the stored rule no
 * longer checks against the layer's attributes: that denies (fail closed).
 * `export` is true when the team also has the export permission (D-099), and
 * `write` when it has the write permission (D-125); an export or write row
 * without a read row means nothing, so it is not kept.
 */
export interface CachedPermission {
  id: string;
  rowFilter: RowRule | null | "invalid";
  export: boolean;
  write: boolean;
  /** Its publishers manage the layer (D-169): only ever beside a whole-layer read. */
  manage: boolean;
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
  /** Each team's read permissions, with export, write and manage: team id → layer id → permission (D-083, D-099, D-125, D-169). */
  permissionsByTeam: ReadonlyMap<string, ReadonlyMap<string, CachedPermission>>;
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
 * The permissions by team, each stored rule checked again against its layer's
 * current attributes: a re-ingest may have dropped an attribute a rule tests.
 * Such a rule becomes "invalid", which denies (D-086: fail closed).
 */
export function permissionsByTeam(
  rows: readonly {
    id: string;
    teamId: string;
    layerId: string;
    rowFilter: unknown;
    /** Read when absent. */
    action?: "read" | "export" | "write" | "manage";
  }[],
  layersById: ReadonlyMap<string, Pick<CachedLayer, "attributes">>,
  log: (message: string) => void = (m) => console.warn(`[karta-app] ${m}`),
): Map<string, Map<string, CachedPermission>> {
  const byTeam = new Map<string, Map<string, CachedPermission>>();
  // The other rows only mark the read row of the same team and layer (D-099, D-125, D-169).
  const marked = (action: "export" | "write" | "manage") =>
    new Set(rows.filter((p) => p.action === action).map((p) => `${p.teamId}/${p.layerId}`));
  const exports = marked("export");
  const writes = marked("write");
  const manages = marked("manage");
  for (const p of rows) {
    if (p.action !== undefined && p.action !== "read") continue;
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
          errors: [{ path: "", message: `could not be checked: ${reason(e)}` }],
        };
      }
      if (check.ok) rowFilter = check.rule;
      else {
        rowFilter = "invalid";
        log(
          `Permission ${p.id}: the row rule no longer fits layer ${p.layerId} ` +
            `(${check.errors[0]?.path || "rule"} ${check.errors[0]?.message ?? ""}); the team reads nothing of it.`,
        );
      }
    }
    const forTeam = byTeam.get(p.teamId) ?? new Map<string, CachedPermission>();
    forTeam.set(p.layerId, {
      id: p.id,
      rowFilter,
      export: exports.has(`${p.teamId}/${p.layerId}`),
      write: writes.has(`${p.teamId}/${p.layerId}`),
      manage: manages.has(`${p.teamId}/${p.layerId}`),
    });
    byTeam.set(p.teamId, forTeam);
  }
  return byTeam;
}

/** The rows of each layer's table as last analysed; a view, or a table never analysed, has none. */
async function estimatedRows(db: Db): Promise<Map<string, number>> {
  const { rows } = await db.execute<{ id: string; rows: number }>(sql`
    select l.id, c.reltuples::float8 as rows
    from karta.layers l
    join pg_namespace n on n.nspname = l.source_schema
    join pg_class c on c.relnamespace = n.oid and c.relname = l.source_table
    where l.kind = 'vector' and c.reltuples > 0
  `);
  return new Map(rows.map((r) => [r.id, r.rows]));
}

/** Reads the whole catalog. It is small: one row per layer, team and map. */
export async function loadCatalog(
  db: Db,
  log: (message: string) => void = (m) => console.warn(`[karta-app] ${m}`),
  dataSchema = "karta_data",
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
  const layerRows = await db
    .select({ ...columns, hasRecipe: hasRecipeSql(sql`${schema.layers}.id`) })
    .from(schema.layers)
    .where(served);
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
      sourceTable: schema.builds.sourceTable,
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
  // Fail closed: karta-app never reads what isn't a plain table with its rights (D-223).
  const notPlain = await layersNotPlain(db, dataSchema);
  const estimates = await estimatedRows(db);
  const rows: CachedLayer[] = layerRows.flatMap((l): CachedLayer[] => {
    const reason = notPlain.get(l.id);
    if (reason !== undefined) {
      log(notPlainMessage(l.id, reason));
      return [];
    }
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
    const estimate = estimates.get(l.id);
    return [
      {
        ...l,
        ...(build ? { build } : {}),
        ...(estimate !== undefined ? { estimatedRows: estimate } : {}),
      },
    ];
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
      .select({
        id: schema.fonts.id,
        name: schema.fonts.name,
        sourceKey: schema.fonts.sourceKey,
        storagePrefix: schema.fonts.storagePrefix,
      })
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
    f.name && f.storagePrefix
      ? [{ id: f.id, name: f.name, sourceKey: f.sourceKey, storagePrefix: f.storagePrefix }]
      : [],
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
      openedLayerIds: schema.maps.openedLayerIds,
      view: schema.maps.view,
      groups: schema.maps.groups,
      design: schema.maps.design,
      ownerId: schema.maps.ownerId,
      personal: sql<boolean>`${schema.teams.id} is not null`,
    })
    .from(schema.maps)
    // At most one each, by its unique index.
    .leftJoin(schema.teams, eq(schema.teams.personalUserId, schema.maps.ownerId));
  const mapLayerRows = await db
    .select({
      mapId: schema.mapLayers.mapId,
      layerId: schema.mapLayers.layerId,
      styleId: schema.mapLayers.styleId,
      visible: schema.mapLayers.visible,
      opacity: schema.mapLayers.opacity,
      groupId: schema.mapLayers.groupId,
      filter: schema.mapLayers.filter,
      interaction: schema.mapLayers.interaction,
      style: schema.mapLayers.style,
      below: schema.mapLayers.below,
    })
    .from(schema.mapLayers)
    .orderBy(asc(schema.mapLayers.mapId), asc(schema.mapLayers.position));
  const layersOfMap = new Map<string, CachedMapLayer[]>();
  const layersById = new Map(rows.map((l) => [l.id, l]));
  for (const { mapId, filter: rule, ...ml } of mapLayerRows) {
    const list = layersOfMap.get(mapId) ?? [];
    const layer = layersById.get(ml.layerId);
    let filter: CachedMapLayer["filter"] = null;
    if (rule !== null && layer) {
      const result = translateFilter(rule, layer);
      filter = result.ok ? { rule, expression: result.expression } : "invalid";
      if (!result.ok) {
        log(
          `Map ${mapId}: the filter on layer ${ml.layerId} no longer fits it (${result.reason}); the map shows nothing of it.`,
        );
      }
    }
    list.push({ ...ml, filter });
    layersOfMap.set(mapId, list);
  }
  const shareRows = await db
    .select({
      mapId: schema.mapTeams.mapId,
      teamId: schema.mapTeams.teamId,
      grants: schema.mapTeams.grants,
      grantedLayerIds: schema.mapTeams.grantedLayerIds,
    })
    .from(schema.mapTeams);
  const teamsOfMap = new Map<string, Map<string, ReadonlySet<string>>>();
  for (const share of shareRows) {
    const teams = teamsOfMap.get(share.mapId) ?? new Map<string, ReadonlySet<string>>();
    teams.set(share.teamId, new Set(share.grants ? share.grantedLayerIds : []));
    teamsOfMap.set(share.mapId, teams);
  }
  const maps: CachedMap[] = mapRows.map((m) => ({
    ...m,
    openedLayerIds: new Set(m.openedLayerIds),
    layers: layersOfMap.get(m.id) ?? [],
    teams: teamsOfMap.get(m.id) ?? new Map(),
  }));
  const keyRows = await db
    .select({
      id: schema.apiKeys.id,
      kind: schema.apiKeys.kind,
      mapId: schema.apiKeys.mapId,
      userId: schema.apiKeys.userId,
      keyHash: schema.apiKeys.keyHash,
      userStatus: schema.users.status,
      userRole: schema.users.role,
      expiresAt: schema.apiKeys.expiresAt,
      revokedAt: schema.apiKeys.revokedAt,
    })
    .from(schema.apiKeys)
    .leftJoin(schema.users, eq(schema.users.id, schema.apiKeys.userId))
    .where(isNull(schema.apiKeys.revokedAt));
  // The teams of everyone with a personal key, in the same load (D-166).
  const memberRows = await db
    .select({ userId: schema.teamMembers.userId, teamId: schema.teamMembers.teamId })
    .from(schema.teamMembers)
    .where(
      exists(
        db
          .select({ id: schema.apiKeys.id })
          .from(schema.apiKeys)
          .where(
            and(
              eq(schema.apiKeys.userId, schema.teamMembers.userId),
              eq(schema.apiKeys.kind, "personal"),
              isNull(schema.apiKeys.revokedAt),
            ),
          ),
      ),
    )
    .orderBy(asc(schema.teamMembers.teamId));
  const teamsOfUser = new Map<string, string[]>();
  for (const { userId, teamId } of memberRows) {
    const teams = teamsOfUser.get(userId) ?? [];
    teams.push(teamId);
    teamsOfUser.set(userId, teams);
  }
  const apiKeysByHash = new Map<string, CachedApiKey>(
    keyRows.map(({ keyHash, userStatus, ...k }) => [
      keyHash,
      {
        ...k,
        userTeamIds: k.userId ? (teamsOfUser.get(k.userId) ?? []) : [],
        userIsAdmin: k.userRole !== null && can({ role: k.userRole }, "administer"),
        userActive: userStatus === "active",
      },
    ]),
  );
  const permissionRows = await db
    .select({
      id: schema.permissions.id,
      teamId: schema.permissions.teamId,
      layerId: schema.permissions.layerId,
      rowFilter: schema.permissions.rowFilter,
      action: schema.permissions.action,
    })
    .from(schema.permissions);
  return {
    apiKeysByHash,
    permissionsByTeam: permissionsByTeam(permissionRows, layersById),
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
  /**
   * `own` is the cache's own connection, the one that listens, while it is up: a
   * load on it waits for nobody (D-223). A map is saved in a transaction that asks
   * for the catalog, and the pool may have no second connection to give.
   */
  load: (own?: Db) => Promise<CatalogSnapshot>;
  /** Direct connection for LISTEN; omit to rely on the TTL alone (tests). */
  listenUrl?: string | undefined;
  /** Safety net: a snapshot older than this is reloaded before use (D-044). */
  ttlMs: number;
  log?: (message: string) => void;
  now?: () => number;
}

const REFRESH_DELAY_MS = 50;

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
  private refreshTimer: NodeJS.Timeout | undefined;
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
    clearTimeout(this.refreshTimer);
    const listener = this.listener;
    this.listener = undefined;
    await listener?.end().catch(() => {});
  }

  /** True while the LISTEN connection is up. */
  get listening(): boolean {
    return this.listener !== undefined;
  }

  /** How long ago the snapshot was read; undefined before the first one. */
  ageMs(): number | undefined {
    return this.snapshot && this.now() - this.loadedAt;
  }

  /**
   * Marks the snapshot stale at once, and reloads it in the background a moment later: a
   * change comes twice, from the route and as a NOTIFY, and often several come together.
   * Whoever reads in between loads it then, and leaves nothing for the timer to do.
   */
  invalidate(): void {
    this.generation++;
    if (this.refreshTimer || this.stopped) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      this.current().catch((e: unknown) => this.log(`Catalog reload failed: ${reason(e)}`));
    }, REFRESH_DELAY_MS);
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
          snapshot = await this.load();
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

  private async load(): Promise<CatalogSnapshot> {
    const { listener } = this;
    if (listener) {
      try {
        // As a Db without a pool, which a load never asks for.
        const own = drizzle(listener, { schema, casing: "snake_case" });
        return await this.options.load(own as unknown as Db);
      } catch (e) {
        this.log(
          `Catalog: its own connection could not read it (${e instanceof Error ? e.message : String(e)}); using the pool.`,
        );
      }
    }
    return this.options.load();
  }

  private async connectListener(): Promise<void> {
    const client = new pg.Client({
      ...poolSettings(this.options.listenUrl ?? "", "30s", 1),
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
