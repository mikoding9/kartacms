/**
 * kartaCMS's own tables, all in the `karta` schema (D-039). See
 * docs/architecture/06-data-model.md. Only the tables Milestone 1 needs are
 * declared so far; the others arrive with the features that use them.
 *
 * After changing this file: `pnpm --filter @karta/server db:generate`.
 * Grants to the runtime roles are written by hand in the same migration
 * sequence (see migrations/README.md).
 */

import type { FieldRules } from "@karta/job-types/form-rules";
import type { LayerInteraction, MapDesign } from "@karta/job-types/map-design";
import type { Below } from "@karta/job-types/map-scene";
import type { Recipe } from "@karta/job-types/recipe";
import type { RowRule } from "@karta/job-types/row-rule";
import type { ToolManifest } from "@karta/job-types/tool";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  customType,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { USER_ROLES } from "../auth/roles.js";
import type { LayerStyleSpec } from "../registry/starting-styles.js";

export const karta = pgSchema("karta");

/** A source column that becomes a feature property in tiles. */
export interface LayerAttribute {
  name: string;
  /** PostgreSQL type, as format_type() gives it. */
  type: string;
}

/** How numbers and dates are shown (D-158); only the keys that suit the attribute's type apply. */
export interface FieldFormat {
  /** Numbers: 0 to 10 digits after the decimal point. */
  decimals?: number | undefined;
  /** Numbers: group thousands, the reader's way. */
  thousands?: boolean | undefined;
  /** Numbers: before and after the value, such as a unit. */
  prefix?: string | undefined;
  suffix?: string | undefined;
  date?: "short" | "medium" | "long" | "iso" | undefined;
}

/** One attribute's presentation (D-158). Absent keys mean the default. */
export interface LayerField {
  name: string;
  label?: string | undefined;
  description?: string | undefined;
  /** False: left out of popups. It is still in tiles, the API and exports. */
  popup?: boolean | undefined;
  format?: FieldFormat | undefined;
  /** An http(s) address as a link, an https one as an image (D-159), or text as Markdown (D-189). */
  display?: "link" | "image" | "markdown" | undefined;
  /** For a link or an image: the address, with `{value}` where the value goes (D-188). */
  template?: string | undefined;
  /** What the field asks of an edit (D-180); not a database constraint. */
  rules?: FieldRules | undefined;
}

export const layerKind = karta.enum("layer_kind", ["vector", "raster"]);
export const layerSourceType = karta.enum("layer_source_type", [
  "postgis_table",
  "upload",
  "remote",
]);
export const layerMode = karta.enum("layer_mode", ["live", "cached", "published"]);
export const visibility = karta.enum("visibility", ["public", "private"]);
export const basemapType = karta.enum("basemap_type", ["vector_style", "raster_tiles"]);
export const userStatus = karta.enum("user_status", ["active", "disabled"]);
// What a person may do (D-165); the abilities of each are in auth/roles.ts.
export const userRole = karta.enum("user_role", USER_ROLES);
export const uploadStatus = karta.enum("upload_status", [
  "pending",
  "uploaded",
  "processing",
  "done",
  "failed",
  "aborted",
]);
export const apiKeyKind = karta.enum("api_key_kind", ["map", "personal"]);
// What a personal key may do on /api (D-172); a map key only reads.
export const apiKeyAccess = karta.enum("api_key_access", ["read", "write"]);
export const fontStatus = karta.enum("font_status", ["pending", "ready", "failed"]);
export const buildFormat = karta.enum("build_format", ["pmtiles", "cog"]);
// How a raster build's display tiles hold their pixels (D-103).
export const tileEncoding = karta.enum("tile_encoding", ["image", "dem"]);

/** A data raster's value encoding: value = code * scale + offset, code 0 is nodata (D-103). */
export interface DemEncoding {
  scale: number;
  offset: number;
}
// export and write need read, and use the read row rule of the same team (D-083, D-099, D-166).
// manage needs a read of the whole layer, and does something for the team's publishers only (D-169).
export const permissionAction = karta.enum("permission_action", [
  "read",
  "export",
  "write",
  "manage",
]);
export const exportFormat = karta.enum("export_format", [
  "gpkg",
  "geojson",
  "csv",
  "shapefile",
  "flatgeobuf",
  "kml",
]);
export const invitationKind = karta.enum("invitation_kind", ["invite", "reset"]);
export const jobStatus = karta.enum("job_status", [
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled",
]);

export const scheduleEvery = karta.enum("schedule_every", ["hour", "day", "week"]);
export const scheduleStatus = karta.enum("schedule_status", [
  "running",
  "ok",
  "unchanged",
  "failed",
  // Its job was cancelled: neither a success nor a failure.
  "cancelled",
]);
export const deliveryStatus = karta.enum("delivery_status", ["pending", "delivered", "failed"]);

/** What a webhook can be told of (D-177). */
export const WEBHOOK_EVENTS = [
  "layer.created",
  "layer.updated",
  "layer.data_changed",
  "layer.deleted",
  "map.created",
  "map.updated",
  "map.deleted",
  "job.failed",
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
};

/** What an admin decided about changing a registered table's features (D-192). */
export interface TableUnlock {
  unlocked: boolean;
  /** When and by whom it was last unlocked. */
  at: string;
  by: string | null;
  /** The table they decided on (`pg_class.oid`): one made again under its name is another. */
  tableOid: number;
  /** The triggers they were shown, as keys of what each one says. */
  triggers: string[];
}

export const layers = karta.table(
  "layers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    slug: text("slug").notNull(),
    kind: layerKind("kind").notNull(),
    sourceType: layerSourceType("source_type").notNull(),
    // Source table, for postgis_table and upload layers. Never altered (rule 1).
    sourceSchema: text("source_schema"),
    sourceTable: text("source_table"),
    geometryColumn: text("geometry_column"),
    // From the column's type modifier: Point, MultiPolygon, Geometry (any), ...
    geometryType: text("geometry_type"),
    srid: integer("srid"),
    primaryKey: text("primary_key"),
    // The feature id for OGC API Features and the item API (D-089): null means
    // the single-column primary key. Another column must be integer, text or
    // uuid, not null, with a unique index of its own; checked when saved.
    featureIdColumn: text("feature_id_column"),
    // Optional date or timestamp attribute that `datetime` filters on (D-088).
    timeAttribute: text("time_attribute"),
    // Text attributes the viewer's search looks in (D-134); empty: not searched.
    // Chosen by an admin among the text attributes, at most 10; no revision bump.
    searchAttributes: text("search_attributes").array().notNull().default(sql`'{}'::text[]`),
    // Raster layers (D-103): what inspection found (size, bands, types, nodata,
    // system, resolution, extent, statistics, colour table) and the settings
    // the current build used. Written by the worker.
    raster: jsonb("raster").$type<Record<string, unknown>>(),
    // For upload layers: the upload the table was loaded from. One upload can
    // give several layers, one per table in the file (D-059).
    uploadId: uuid("upload_id").references((): AnyPgColumn => uploads.id, { onDelete: "set null" }),
    // Columns put in tiles as feature properties, captured at registration, so
    // the tile path never introspects the source table (D-044).
    attributes: jsonb("attributes").$type<LayerAttribute[]>().notNull().default([]),
    // How attributes are shown (D-158): ordered, at most one entry each, by name.
    // Presentation only, so no revision bump. An entry whose attribute is gone is
    // ignored. popupTitle: the attribute whose value heads a feature's popup.
    fields: jsonb("fields").$type<LayerField[]>().notNull().default([]),
    popupTitle: text("popup_title"),
    // A registered table's features can be changed once an admin unlocks them
    // (D-192). Null: never unlocked.
    editing: jsonb("editing").$type<TableUnlock>(),
    // Features can have photos and PDFs (D-186). Private: only for signed-in people
    // who read the layer themselves. Neither changes a tile, so no revision bump.
    attachmentsEnabled: boolean("attachments_enabled").notNull().default(false),
    attachmentsPrivate: boolean("attachments_private").notNull().default(false),
    // New layers start live and private (D-013, D-054).
    mode: layerMode("mode").notNull().default("live"),
    // Bumped by a re-ingest, a tile-altering configuration change, or refresh (D-051).
    revision: bigint("revision", { mode: "number" }).notNull().default(1),
    // Cached mode only: tiles older than this are rebuilt (D-042). Required
    // while cached, from 1 minute to 30 days (D-074); kept when the mode changes.
    cacheMaxAgeSeconds: integer("cache_max_age_seconds"),
    visibility: visibility("visibility").notNull().default("private"),
    // While public: in the catalogue and open to search engines, as an admin decides (D-208).
    listed: boolean("listed").notNull().default(false),
    title: text("title").notNull(),
    description: text("description"),
    attribution: text("attribution"),
    licence: text("licence"),
    // Catalogue metadata (D-122): free-text keywords and who to ask about the data.
    keywords: text("keywords").array().notNull().default(sql`'{}'::text[]`),
    contact: text("contact"),
    // The thumbnail captured in the browser (D-123): the storage key is
    // thumbnails/<id> under the prefix, never reused; null when there is none.
    thumbnailId: uuid("thumbnail_id"),
    thumbnailType: text("thumbnail_type"),
    // [west, south, east, north] in WGS84.
    extent: doublePrecision("extent").array(4),
    minZoom: smallint("min_zoom").notNull().default(0),
    maxZoom: smallint("max_zoom").notNull().default(22),
    // The build a published layer serves (D-078). Set, with mode = 'published',
    // only by the worker in the transaction that completes a build.
    currentBuildId: uuid("current_build_id").references((): AnyPgColumn => builds.id),
    // Nullable pointer, set in the same transaction that creates the style (06-data-model).
    defaultStyleId: uuid("default_style_id").references((): AnyPgColumn => styles.id, {
      onDelete: "set null",
    }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("layers_slug_key").on(t.slug),
    // A source table is registered at most once.
    uniqueIndex("layers_source_table_key")
      .on(t.sourceSchema, t.sourceTable)
      .where(sql`${t.sourceTable} is not null`),
    check(
      "layers_cache_max_age_range",
      sql`${t.cacheMaxAgeSeconds} is null or ${t.cacheMaxAgeSeconds} between 60 and 2592000`,
    ),
    check(
      "layers_cached_has_max_age",
      sql`${t.mode} <> 'cached' or ${t.cacheMaxAgeSeconds} is not null`,
    ),
    // A layer is published exactly when it has a current build (D-078).
    check(
      "layers_published_has_build",
      sql`(${t.mode} = 'published') = (${t.currentBuildId} is not null)`,
    ),
  ],
);

/**
 * Published files of a layer (D-078). The worker inserts a row only for a
 * finished build. Superseded builds are deleted by the cleanup task after the
 * grace period (D-052, D-081): first the file, then the row.
 */
export const builds = karta.table(
  "builds",
  {
    id: uuid("id").primaryKey(),
    // Null once the layer is deleted: the row outlives it, superseded at the
    // deletion, so cleanup waits the full grace period before removing the file
    // that replicas or signed URLs may still reach (D-081).
    layerId: uuid("layer_id").references((): AnyPgColumn => layers.id, { onDelete: "set null" }),
    format: buildFormat("format").notNull(),
    // builds/<layer id>/<build id>.pmtiles, relative to the storage prefix; never reused (rule 7).
    storageKey: text("storage_key").notNull(),
    size: bigint("size", { mode: "number" }).notNull(),
    minZoom: smallint("min_zoom").notNull(),
    maxZoom: smallint("max_zoom").notNull(),
    // [west, south, east, north] in WGS84, from the file's header.
    bounds: doublePrecision("bounds").array(4),
    jobId: uuid("job_id").references((): AnyPgColumn => jobs.id, { onDelete: "set null" }),
    // A raster build (format cog, D-102): storage_key is the COG, tiles_key the
    // PMTiles of display tiles. Null for vector builds.
    tilesKey: text("tiles_key"),
    tilesSize: bigint("tiles_size", { mode: "number" }),
    tileEncoding: tileEncoding("tile_encoding"),
    // dem only: the value encoding.
    encoding: jsonb("encoding").$type<DemEncoding>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // The table its features came from (D-186): a feature's number means something
    // else in another one. Null for rasters and for builds from before 0.6.0.
    sourceTable: text("source_table"),
    // Set when another build replaces it or the layer leaves published mode.
    supersededAt: timestamp("superseded_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("builds_storage_key_key").on(t.storageKey),
    uniqueIndex("builds_tiles_key_key").on(t.tilesKey).where(sql`${t.tilesKey} is not null`),
    // A COG build has its display tiles; a PMTiles build has none (D-102).
    check(
      "builds_raster_has_tiles",
      sql`(${t.format} = 'cog') = (${t.tilesKey} is not null and ${t.tileEncoding} is not null)`,
    ),
    check(
      "builds_dem_has_encoding",
      sql`(${t.tileEncoding} = 'dem') = (${t.encoding} is not null)`,
    ),
    index("builds_layer_created_idx").on(t.layerId, t.createdAt),
    index("builds_superseded_idx").on(t.supersededAt).where(sql`${t.supersededAt} is not null`),
    check("builds_zoom_range", sql`${t.minZoom} >= 0 and ${t.minZoom} <= ${t.maxZoom}`),
  ],
);

/**
 * A data-schema table a re-ingest replaced (D-117). The worker records it in
 * the transaction that swaps the layer to its new table; `cleanup` drops it
 * once it is older than the grace period and no layer points at it. No
 * foreign keys: the row outlives its layer and job, as the table does.
 */
export const retiredTables = karta.table(
  "retired_tables",
  {
    schemaName: text("schema_name").notNull(),
    tableName: text("table_name").notNull(),
    /** The layer it belonged to, for the log; it may be gone. */
    layerId: uuid("layer_id"),
    /** The re-ingest job that replaced it. */
    jobId: uuid("job_id"),
    retiredAt: timestamp("retired_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.schemaName, t.tableName] })],
);

/**
 * One layer written to a download file by the worker (D-097, D-100). The row
 * outlives its layer and its user (both set null), so cleanup still finds
 * the file; an export without either can no longer be downloaded.
 */
export const exports = karta.table(
  "exports",
  {
    id: uuid("id").primaryKey(),
    layerId: uuid("layer_id").references((): AnyPgColumn => layers.id, { onDelete: "set null" }),
    jobId: uuid("job_id").references((): AnyPgColumn => jobs.id, { onDelete: "set null" }),
    requestedBy: uuid("requested_by").references((): AnyPgColumn => users.id, {
      onDelete: "set null",
    }),
    format: exportFormat("format").notNull(),
    // "EPSG:<code>"; WGS84 for GeoJSON and KML.
    crs: text("crs").notNull(),
    // The export's own area and filters as one row rule (D-098); null: the whole layer.
    filters: jsonb("filters").$type<Record<string, unknown>>(),
    // The caller's access rule when the export was made (D-113), kept apart
    // from the filters; null: none, the whole layer. A download under another
    // rule is refused.
    accessRule: jsonb("access_rule").$type<Record<string, unknown>>(),
    // Registered attribute names; null: all of them.
    attributes: text("attributes").array(),
    layerRevision: bigint("layer_revision", { mode: "number" }).notNull(),
    // exports/<export id>/<filename>, relative to the storage prefix; never reused (rule 7).
    storageKey: text("storage_key").notNull(),
    filename: text("filename").notNull(),
    // Set by the worker when the job completes.
    sizeBytes: bigint("size_bytes", { mode: "number" }),
    featureCount: bigint("feature_count", { mode: "number" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("exports_storage_key_key").on(t.storageKey),
    index("exports_requested_by_created_idx").on(t.requestedBy, t.createdAt),
    index("exports_expires_idx").on(t.expiresAt),
  ],
);

export const styles = karta.table(
  "styles",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    layerId: uuid("layer_id")
      .notNull()
      .references(() => layers.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // MapLibre style rules for this layer (D-023).
    spec: jsonb("spec").notNull(),
    ...timestamps,
  },
  (t) => [
    index("styles_layer_id_idx").on(t.layerId),
    // Names are unique per layer, ignoring case (D-062).
    uniqueIndex("styles_layer_name_key").on(t.layerId, sql`lower(${t.name})`),
  ],
);

export const basemaps = karta.table(
  "basemaps",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    type: basemapType("type").notNull(),
    url: text("url").notNull(),
    attribution: text("attribution"),
    isDefault: boolean("is_default").notNull().default(false),
    // Its picture, as a map's (D-123, D-198); null when there is none.
    thumbnailId: uuid("thumbnail_id"),
    thumbnailType: text("thumbnail_type"),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("basemaps_name_key").on(t.name),
    // At most one default; that one always exists is enforced by the app (D-031).
    uniqueIndex("basemaps_one_default").on(t.isDefault).where(sql`${t.isDefault}`),
  ],
);

// --- Maps (D-026, D-067, D-068) -------------------------------------------------

/** A group of a map's layers (D-174). Which layers are in it is on `map_layers`. */
export interface MapGroup {
  id: string;
  title: string;
  /** Starts folded in the viewer. */
  folded: boolean;
}

/** The saved initial view of a map; absent means "fit to the layers" (D-068). */
export interface MapView {
  center: [number, number];
  zoom: number;
  bearing: number;
  pitch: number;
}

export const maps = karta.table(
  "maps",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // In URLs: /pub/maps/<slug>/style.json. Editable; no redirects (D-069).
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    description: text("description"),
    ownerId: uuid("owner_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    // Null: the instance default basemap, unless noBasemap (D-068).
    basemapId: uuid("basemap_id").references(() => basemaps.id, { onDelete: "set null" }),
    noBasemap: boolean("no_basemap").notNull().default(false),
    // Only private until sharing arrives (D-067).
    visibility: visibility("visibility").notNull().default("private"),
    // While public: in the catalogue and open to search engines, as an admin decides (D-208).
    listed: boolean("listed").notNull().default(false),
    // An admin made someone else's public map private: only an admin opens it again (D-208).
    takenDown: boolean("taken_down").notNull().default(false),
    // The layers a public map reads whole for everyone though they aren't
    // public (D-170); empty while the map is private.
    openedLayerIds: uuid("opened_layer_ids").array().notNull().default(sql`'{}'::uuid[]`),
    view: jsonb("view").$type<MapView>(),
    // The groups its layers stand in (D-174), in no particular order.
    groups: jsonb("groups").$type<MapGroup[]>().notNull().default(sql`'[]'::jsonb`),
    // How the map's page looks (D-202); null: as a map without a design.
    design: jsonb("design").$type<MapDesign>(),
    // The upload of the sample data it was made for (D-219); null for every other map, a
    // copy of this one too.
    sampleUploadId: uuid("sample_upload_id").references((): AnyPgColumn => uploads.id, {
      onDelete: "set null",
    }),
    // Catalogue metadata and thumbnail, as on layers (D-122, D-123).
    keywords: text("keywords").array().notNull().default(sql`'{}'::text[]`),
    thumbnailId: uuid("thumbnail_id"),
    thumbnailType: text("thumbnail_type"),
    // Someone chose the picture, so the editor's own at a save doesn't replace it (D-230).
    thumbnailChosen: boolean("thumbnail_chosen").notNull().default(false),
    // Bumped by every save; a save names the revision it started from (D-069).
    revision: integer("revision").notNull().default(1),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("maps_slug_key").on(t.slug),
    uniqueIndex("maps_sample_upload_id_key").on(t.sampleUploadId),
  ],
);

/**
 * Instance-wide settings an admin changes in the panel, one row per key
 * (D-122). `catalogue`: `{ enabled, title, intro }`. Also `person_deletion:<user id>`,
 * the approval of a deletion with the data that is not finished (D-197).
 */
export const instanceSettings = karta.table("instance_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").$type<Record<string, unknown>>().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => "bytea",
});

/**
 * The edit log (D-128): one row per saved feature edit, written in the same
 * transaction as the edit. `before` and `after` are GeoJSON Features in WGS84
 * (null for an insert's before and a delete's after). Whoever manages the layer
 * reads it (D-169). The worker's cleanup deletes rows older than
 * KARTA_EDIT_HISTORY_DAYS (D-181).
 */
export const featureEditAction = karta.enum("feature_edit_action", ["insert", "update", "delete"]);

export const featureEdits = karta.table(
  "feature_edits",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    layerId: uuid("layer_id")
      .notNull()
      .references((): AnyPgColumn => layers.id, { onDelete: "cascade" }),
    // The feature id as text, whatever the id column's type.
    featureId: text("feature_id").notNull(),
    action: featureEditAction("action").notNull(),
    // Null once the user is deleted; the edit stays in the log.
    userId: uuid("user_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    // The API key it was made with, as in the audit log (D-173); null for a session.
    keyName: text("key_name"),
    keyPrefix: text("key_prefix"),
    before: jsonb("before"),
    after: jsonb("after"),
    // What a restore needs beside `before` (D-181). The geometry before the edit as
    // the table held it (EWKB): GeoJSON rounds it, changes its system and drops M.
    beforeGeometry: bytea("before_geometry"),
    // The same after the edit: an area rule is judged on both.
    afterGeometry: bytea("after_geometry"),
    // The table that was edited: after a replace the layer has another one, with
    // other features behind the same ids.
    sourceTable: text("source_table"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // For the cleanup.
    index("feature_edits_created_idx").on(t.createdAt),
    index("feature_edits_layer_created_idx").on(t.layerId, t.createdAt),
    index("feature_edits_layer_feature_idx").on(t.layerId, t.featureId),
  ],
);

export const attachmentStatus = karta.enum("attachment_status", [
  "pending", // asked for; its file is not there yet
  "processing", // a job looks at it
  "ready",
  "failed", // refused, with the reason in `error`
]);
export const attachmentKind = karta.enum("attachment_kind", ["image", "pdf"]);

/**
 * Photos and PDFs on the features of uploaded layers (D-186, D-187). One belongs to
 * a feature only while the layer still has `source_table` and `id_column`: after a
 * replace the same number is another feature. Its files lie under
 * attachments/<layer id>/<id>/ and outlive the row's use until the clean-up.
 */
export const attachments = karta.table(
  "attachments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Null once the layer is deleted; the clean-up removes the files, then the row.
    layerId: uuid("layer_id").references((): AnyPgColumn => layers.id, { onDelete: "set null" }),
    sourceTable: text("source_table").notNull(),
    idColumn: text("id_column").notNull(),
    // The feature id as text, as in feature_edits.
    featureId: text("feature_id").notNull(),
    status: attachmentStatus("status").notNull().default("pending"),
    // From the content, by the worker; null until then.
    kind: attachmentKind("kind"),
    // As the person's file was called; shown, never used as a path.
    filename: text("filename").notNull(),
    contentType: text("content_type").notNull(),
    caption: text("caption"),
    position: integer("position").notNull(),
    // Relative to the storage prefix (rule 5). large and small are images only.
    originalKey: text("original_key").notNull(),
    largeKey: text("large_key"),
    smallKey: text("small_key"),
    size: bigint("size", { mode: "number" }).notNull(),
    // Of large and small together.
    versionsSize: bigint("versions_size", { mode: "number" }).notNull().default(0),
    // Of the upright picture as it came.
    width: integer("width"),
    height: integer("height"),
    // A short message for people.
    error: text("error"),
    createdBy: uuid("created_by").references((): AnyPgColumn => users.id, {
      onDelete: "set null",
    }),
    // Hidden at once, kept for 30 days.
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    deletedBy: uuid("deleted_by").references((): AnyPgColumn => users.id, {
      onDelete: "set null",
    }),
    // It went with its feature, and comes back with it (D-181).
    deletedWithFeature: boolean("deleted_with_feature").notNull().default(false),
    // SHA-256 of the file as it came, in hex, by the worker: an import skips what is there.
    contentHash: text("content_hash"),
    // The import that added it (D-190); null: a person did, or the import is forgotten.
    importId: uuid("import_id").references((): AnyPgColumn => attachmentImports.id, {
      onDelete: "set null",
    }),
    ...timestamps,
  },
  (t) => [
    index("attachments_layer_feature_idx").on(t.layerId, t.featureId),
    // For the storage limit (D-196).
    index("attachments_created_by_idx").on(t.createdBy),
    index("attachments_import_idx").on(t.importId).where(sql`${t.importId} is not null`),
    // For the clean-up.
    index("attachments_deleted_idx").on(t.deletedAt).where(sql`${t.deletedAt} is not null`),
    uniqueIndex("attachments_original_key_key").on(t.originalKey),
    check(
      "attachments_ready_is_whole",
      sql`${t.status} <> 'ready' or (${t.kind} is not null and
        (${t.kind} = 'image') = (${t.largeKey} is not null and ${t.smallKey} is not null))`,
    ),
  ],
);

export const mapLayers = karta.table(
  "map_layers",
  {
    mapId: uuid("map_id")
      .notNull()
      .references(() => maps.id, { onDelete: "cascade" }),
    // A layer at most once per map (D-068); deleting a layer removes it from its maps.
    layerId: uuid("layer_id")
      .notNull()
      .references(() => layers.id, { onDelete: "cascade" }),
    // Null: the layer's default style. Deleting the style falls back to it.
    styleId: uuid("style_id").references(() => styles.id, { onDelete: "set null" }),
    // 0 is drawn first (bottom).
    position: integer("position").notNull(),
    visible: boolean("visible").notNull().default(true),
    opacity: doublePrecision("opacity").notNull().default(1),
    // One of the map's `groups` (D-174); null: none.
    groupId: uuid("group_id"),
    // The rows the map shows, a row rule (D-175): for display, not for access.
    filter: jsonb("filter").$type<RowRule>(),
    // What a click and the pointer do on its features (D-206); its texts name fields.
    interaction: jsonb("interaction").$type<LayerInteraction>(),
    // A style of this map alone (D-205), instead of `style_id`; it names fields.
    style: jsonb("style").$type<LayerStyleSpec>(),
    // Under the basemap's names or buildings (D-205); null: above all of it.
    below: text("below").$type<Below>(),
  },
  (t) => [
    primaryKey({ columns: [t.mapId, t.layerId] }),
    uniqueIndex("map_layers_position_key").on(t.mapId, t.position),
    index("map_layers_layer_id_idx").on(t.layerId),
    index("map_layers_style_id_idx").on(t.styleId),
    check("map_layers_below", sql`${t.below} in ('names', 'buildings')`),
    check("map_layers_opacity_range", sql`${t.opacity} >= 0 and ${t.opacity} <= 1`),
  ],
);

/**
 * What someone has changed on a map and not saved (D-207), one per map and
 * person. Never in the catalog: only /api reads it, for the editor and the
 * preview. Rows nobody touched for 30 days are deleted.
 */
export const mapDrafts = karta.table(
  "map_drafts",
  {
    // In the preview's address, /preview/<id>.
    id: uuid("id").primaryKey().defaultRandom(),
    mapId: uuid("map_id")
      .notNull()
      .references(() => maps.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // The map's revision the changes started from.
    baseRevision: integer("base_revision").notNull(),
    // Null: nothing is unsaved, and the preview shows the map as saved.
    doc: jsonb("doc").$type<Record<string, unknown>>(),
    // Bumped by every write; a write names the version it follows.
    version: integer("version").notNull().default(1),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("map_drafts_map_user_key").on(t.mapId, t.userId),
    index("map_drafts_user_id_idx").on(t.userId),
    index("map_drafts_updated_at_idx").on(t.updatedAt),
  ],
);

/**
 * What a map was after each save (D-217), to go back to. Only /api reads it, for
 * whoever may edit the map. The clean-up keeps the last 50, those of 30 days, at
 * most 500 without a name, and every one with a name.
 */
export const mapVersions = karta.table(
  "map_versions",
  {
    // In the preview's address, as a draft's.
    id: uuid("id").primaryKey().defaultRandom(),
    mapId: uuid("map_id")
      .notNull()
      .references(() => maps.id, { onDelete: "cascade" }),
    // The map's revision then; it may stand still between two versions.
    revision: integer("revision").notNull(),
    // Who saved it; null for a change outside the editor, or once they are deleted.
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    name: text("name"),
    // The map without its slug and all that decides who sees it. A migration that
    // changes the form of a design or of a map's layers changes it here too.
    doc: jsonb("doc").$type<Record<string, unknown>>().notNull(),
    // The pictures its design names, so that the clean-up needn't read every `doc`.
    pictures: text("pictures").array().notNull().default(sql`'{}'::text[]`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Nulls first, as `order by … desc` asks for them, or it isn't used.
    index("map_versions_map_id_idx").on(
      t.mapId,
      t.revision.desc().nullsFirst(),
      t.createdAt.desc().nullsFirst(),
    ),
    index("map_versions_user_id_idx").on(t.userId),
  ],
);

/**
 * Pictures on maps' pages (D-203), stored as `map-images/<name>`. The design that
 * names one shows it, also that of a copy of the map; one that no design, no
 * draft and no version names for a day is deleted.
 */
export const mapImages = karta.table(
  "map_images",
  {
    name: text("name").primaryKey(),
    // Where it was sent to; null once that map is deleted.
    mapId: uuid("map_id").references(() => maps.id, { onDelete: "set null" }),
    // Whose storage it counts in (D-196).
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    size: integer("size").notNull(),
    // Since when nothing names it.
    unusedSince: timestamp("unused_since", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("map_images_map_id_idx").on(t.mapId),
    index("map_images_created_by_idx").on(t.createdBy),
  ],
);

// --- Map assets (D-063, D-064) ------------------------------------------------

/** A set of SVG icons, built into one sprite sheet (1x and 2x) by the worker. */
export const spriteSets = karta.table(
  "sprite_sets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    // In URLs and in the sprite id `karta-<slug>`.
    slug: text("slug").notNull(),
    // Relative to the storage prefix: <dir>/sprite{,@2x}.{json,png} of the current
    // build, a new key per build (rule 7). Null until the first build.
    storagePrefix: text("storage_prefix"),
    // Bumped by each build; part of the public sprite URL.
    revision: integer("revision").notNull().default(0),
    // Built as signed distance fields: one shape per icon, coloured by the style
    // (D-149). False keeps the SVGs' own colours. Takes effect at the next build.
    sdf: boolean("sdf").notNull().default(true),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("sprite_sets_slug_key").on(t.slug),
    uniqueIndex("sprite_sets_name_key").on(t.name),
  ],
);

export const icons = karta.table(
  "icons",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    spriteSetId: uuid("sprite_set_id")
      .notNull()
      .references(() => spriteSets.id, { onDelete: "cascade" }),
    // The image name in the sheet: [a-z0-9_-], 1 to 64 characters.
    name: text("name").notNull(),
    // The checked SVG; never served publicly (D-063).
    storageKey: text("storage_key").notNull(),
    ...timestamps,
  },
  (t) => [uniqueIndex("icons_set_name_key").on(t.spriteSetId, t.name)],
);

/** Uploaded fonts. The bundled fonts ship with the image and have no row (D-064). */
export const fonts = karta.table(
  "fonts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // The font-stack name, e.g. "Open Sans Semibold", read from the file by the worker.
    name: text("name"),
    status: fontStatus("status").notNull().default("pending"),
    error: text("error"),
    filename: text("filename").notNull(),
    // The uploaded TTF or OTF.
    sourceKey: text("source_key").notNull(),
    // <dir>/<start>-<end>.pbf, a new key per build. Null until built.
    storagePrefix: text("storage_prefix"),
    uploadedBy: uuid("uploaded_by").references((): AnyPgColumn => users.id, {
      onDelete: "set null",
    }),
    ...timestamps,
  },
  (t) => [uniqueIndex("fonts_name_key").on(t.name).where(sql`${t.name} is not null`)],
);

export const attachmentImportStatus = karta.enum("attachment_import_status", [
  "uploading", // its zip is not there yet
  "reading", // a job lists what is in the zip
  "preview", // waits for the person
  "importing",
  "done",
  "stopped", // by a person, on the way: what was added stays
  "failed", // with the reason in `error`: what was added stays
  "undone",
]);
export const attachmentImportWay = karta.enum("attachment_import_way", [
  "name_has_value", // A-12_1.jpg, or A-12/front.jpg, for the feature whose field says A-12
  "folder_has_value", // A-12/1.jpg: only the folder counts, whatever the file is called
  "field_has_name", // the feature's field says IMG_1234.jpg
]);
export const attachmentImportFileStatus = karta.enum("attachment_import_file_status", [
  "found", // in the zip, and nothing is decided
  "unusable", // refused while the zip was read, with the reason in `problem`
  "matched", // the import adds it to `feature_id`
  "unmatched", // the import leaves it out, with the reason in `problem`
  "added",
  "skipped", // the feature has it already
  "refused", // the import could not add it, with the reason in `problem`
]);
/** Why a file is `unmatched` or `skipped`, so that the report has the preview's groups. */
export const attachmentImportFileReason = karta.enum("attachment_import_file_reason", [
  "no_feature",
  "several",
  "over_limit",
  "existing",
  "repeated",
]);

/**
 * Photos and PDFs added from one zip (D-190). As an attachment, it belongs to the
 * layer's data only while the layer still has `source_table` and `id_column`.
 */
export const attachmentImports = karta.table(
  "attachment_imports",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    layerId: uuid("layer_id")
      .notNull()
      .references((): AnyPgColumn => layers.id, { onDelete: "cascade" }),
    sourceTable: text("source_table").notNull(),
    idColumn: text("id_column").notNull(),
    // The zip; null once it is deleted.
    uploadId: uuid("upload_id").references((): AnyPgColumn => uploads.id, {
      onDelete: "set null",
    }),
    // As the person's zip was called; shown, never used as a path.
    filename: text("filename").notNull(),
    status: attachmentImportStatus("status").notNull().default("uploading"),
    // What the person chose; null before that.
    field: text("field"),
    way: attachmentImportWay("way"),
    // A short message for people.
    error: text("error"),
    createdBy: uuid("created_by").references((): AnyPgColumn => users.id, {
      onDelete: "set null",
    }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    undoneAt: timestamp("undone_at", { withTimezone: true }),
    undoneBy: uuid("undone_by").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [
    index("attachment_imports_layer_created_idx").on(t.layerId, t.createdAt),
    // One at a time for a layer.
    uniqueIndex("attachment_imports_layer_active_key")
      .on(t.layerId)
      .where(sql`${t.status} in ('uploading', 'reading', 'preview', 'importing')`),
  ],
);

/** The files of an import's zip, for the preview and the report. */
export const attachmentImportFiles = karta.table(
  "attachment_import_files",
  {
    importId: uuid("import_id")
      .notNull()
      .references((): AnyPgColumn => attachmentImports.id, { onDelete: "cascade" }),
    // Its place in the zip's directory: names in a zip need not differ.
    n: integer("n").notNull(),
    // As the zip says; shown, never used as a path.
    path: text("path").notNull(),
    size: bigint("size", { mode: "number" }).notNull(),
    // SHA-256 in hex; null when it could not be read.
    contentHash: text("content_hash"),
    // NFC, the best first: what a field may say of it. The name's own, then its folders'.
    valueNames: text("value_names").array().notNull(),
    folderNames: text("folder_names").array().notNull(),
    fileNames: text("file_names").array().notNull(),
    status: attachmentImportFileStatus("status").notNull().default("found"),
    reason: attachmentImportFileReason("reason"),
    problem: text("problem"),
    // As text, as in attachments; set when the import starts.
    featureId: text("feature_id"),
  },
  (t) => [primaryKey({ columns: [t.importId, t.n] })],
);

// --- Uploads and jobs -------------------------------------------------------

export type SampleState = "loading" | "ready" | "removing";

/** A file a browser uploads straight to storage (D-060). The original is kept. */
export const uploads = karta.table(
  "uploads",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Relative to the storage prefix (rule 5): uploads/<id>/<cleaned file name>.
    storageKey: text("storage_key").notNull(),
    // As the user gave it; shown, never used as a path.
    filename: text("filename").notNull(),
    size: bigint("size", { mode: "number" }).notNull(),
    contentType: text("content_type").notNull(),
    status: uploadStatus("status").notNull().default("pending"),
    // Set while a multipart upload is open; cleared when it completes or is aborted.
    multipartUploadId: text("multipart_upload_id"),
    partSize: integer("part_size"),
    error: text("error"),
    uploadedBy: uuid("uploaded_by").references((): AnyPgColumn => users.id, {
      onDelete: "set null",
    }),
    // Whose storage limit it counts for (D-196): the uploader's, or, for a file that a
    // schedule fetched, of who set the schedule. It gives no rights, as uploadedBy does.
    countsFor: uuid("counts_for").references((): AnyPgColumn => users.id, {
      onDelete: "set null",
    }),
    // The team that gets the layers made from it (D-169). Null: for admins only,
    // chosen so by an admin, or the team is gone.
    teamId: uuid("team_id").references((): AnyPgColumn => teams.id, { onDelete: "set null" }),
    // The layer whose schedule fetched it (D-176); null: a person uploaded it.
    // These have their own rules for when they go. No foreign key: it says who
    // made the file, also when the layer is gone.
    scheduleLayerId: uuid("schedule_layer_id"),
    // The zip of an import of photos (D-190): not data, and never listed as a file.
    forAttachments: boolean("for_attachments").notNull().default(false),
    // The sample data someone tries Karta with (D-219), and how far it is; null: any
    // other file. `loading` until its map is made, once; `removing` once its removal
    // has begun, which may stay so while another map uses one of its layers.
    sample: text("sample").$type<SampleState>(),
    // Since when the clean-up has found that no layer uses the file and it is no earlier
    // file of a living layer (D-258); null: otherwise, or the clean-up has not looked yet.
    unusedSince: timestamp("unused_since", { withTimezone: true }),
    // Since when the clean-up has found it to be an earlier file of a living layer.
    earlierSince: timestamp("earlier_since", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("uploads_storage_key_key").on(t.storageKey),
    check("uploads_sample", sql`${t.sample} in ('loading', 'ready', 'removing')`),
    // One each, also with two clicks at the same moment. A file that never arrived is none.
    uniqueIndex("uploads_sample_key")
      .on(t.uploadedBy)
      .where(sql`${t.sample} is not null and ${t.status} <> 'aborted'`),
    index("uploads_created_at_idx").on(t.createdAt),
    index("uploads_team_id_idx").on(t.teamId),
    // For the storage limit (D-196).
    index("uploads_counts_for_idx").on(t.countsFor),
    index("uploads_schedule_layer_id_idx")
      .on(t.scheduleLayerId)
      .where(sql`${t.scheduleLayerId} is not null`),
  ],
);

/**
 * The addresses given out to send one file to (D-196), kept after their upload or attachment
 * is gone: a file can still come until they end. See uploads/addresses.ts.
 */
export const sendAddresses = karta.table(
  "send_addresses",
  {
    // The upload's or attachment's key. No foreign key: this outlives them.
    storageKey: text("storage_key").primaryKey(),
    countsFor: uuid("counts_for").references((): AnyPgColumn => users.id, {
      onDelete: "set null",
    }),
    size: bigint("size", { mode: "number" }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    // When the clean-up first deleted what had come; null: not yet.
    cleanedAt: timestamp("cleaned_at", { withTimezone: true }),
  },
  (t) => [
    index("send_addresses_counts_for_idx").on(t.countsFor).where(sql`${t.cleanedAt} is null`),
  ],
);

/**
 * The source of truth for every job (rule 8). Inserted before the job is
 * enqueued on Hatchet (D-061); the worker writes status, progress and result.
 */
export const jobs = karta.table(
  "jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // The task name, e.g. vector-ingest; its payload schema is packages/schemas/jobs/<type>.
    type: text("type").notNull(),
    status: jobStatus("status").notNull().default("queued"),
    // 0 to 1.
    progress: doublePrecision("progress").notNull().default(0),
    layerId: uuid("layer_id").references((): AnyPgColumn => layers.id, { onDelete: "set null" }),
    uploadId: uuid("upload_id").references((): AnyPgColumn => uploads.id, {
      onDelete: "set null",
    }),
    // Ids only (D-061); validated against the job's JSON Schema.
    payload: jsonb("payload").notNull(),
    result: jsonb("result"),
    // A short message for people; never a stack trace or a secret.
    error: text("error"),
    attempts: integer("attempts").notNull().default(0),
    hatchetRunId: text("hatchet_run_id"),
    createdBy: uuid("created_by").references((): AnyPgColumn => users.id, {
      onDelete: "set null",
    }),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index("jobs_created_at_idx").on(t.createdAt),
    // A type filter, newest first (D-143).
    index("jobs_type_created_at_idx").on(t.type, t.createdAt),
    index("jobs_status_idx").on(t.status),
    index("jobs_upload_id_idx").on(t.uploadId),
  ],
);

// --- Access ---------------------------------------------------------------
// teams and team_members are kartaCMS's own; users, sessions, accounts and
// verifications follow better-auth's schema (D-045), in the karta schema with
// plural names.

/** A group of people who read the same layers and maps (D-165), made by admins. */
export const teams = karta.table(
  "teams",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    description: text("description"),
    // Its publishers may make the layers it manages, and maps of them, public (D-170).
    canMakePublic: boolean("can_make_public").notNull().default(false),
    /** Made as one person's own (D-195). Stays when they go, so it never passes for a shared one. */
    personal: boolean("personal").notNull().default(false),
    // Whose own team it is, made with their account (D-195); null for any other
    // team, and once that person is deleted without it.
    personalUserId: uuid("personal_user_id").references((): AnyPgColumn => users.id, {
      onDelete: "set null",
    }),
    ...timestamps,
  },
  (t) => [
    // Unique regardless of case, as single sign-on finds teams by name (D-167).
    uniqueIndex("teams_name_key").on(sql`lower(${t.name})`),
    uniqueIndex("teams_personal_user_id_key").on(t.personalUserId),
  ],
);

/** Who is in a team (D-165): at most MAX_TEAMS_PER_USER teams per person, checked by the app. */
export const teamMembers = karta.table(
  "team_members",
  {
    teamId: uuid("team_id")
      .notNull()
      .references((): AnyPgColumn => teams.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references((): AnyPgColumn => users.id, { onDelete: "cascade" }),
    // Null: carried over from 0.3.0, added by single sign-on, or the admin is gone.
    addedBy: uuid("added_by").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.teamId, t.userId] }),
    index("team_members_user_id_idx").on(t.userId),
  ],
);

export const remoteProtocol = karta.enum("remote_protocol", [
  "xyz",
  "wms",
  "vector_xyz",
  "tilejson",
  "pmtiles",
]);

/** One header or query rule of a proxied layer; values may use `{secret}` (D-092, D-093). */
export interface RemoteRule {
  name: string;
  /** Absent in a query rule: remove the parameter. */
  value?: string;
}

/**
 * Where a remote layer's tiles come from (D-091), and how the proxy fetches
 * them (D-092). The secret is write-only: encrypted with KARTA_SECRETS_KEY,
 * never returned by the API or put in the catalog (D-093).
 */
export const remoteSources = karta.table(
  "remote_sources",
  {
    layerId: uuid("layer_id")
      .primaryKey()
      .references((): AnyPgColumn => layers.id, { onDelete: "cascade" }),
    protocol: remoteProtocol("protocol").notNull(),
    // The address as the admin entered it: a template, a service URL, a
    // TileJSON URL or a PMTiles file URL.
    url: text("url").notNull(),
    // The tile URL template kartaCMS derives from it ({z}/{x}/{y}, or a WMS
    // GetMap with {bbox-epsg-3857}); the file URL for PMTiles.
    urlTemplate: text("url_template").notNull(),
    // Protocol details: tile size, WMS layers, styles and version, source
    // layers, zoom range, bounds, attribution.
    options: jsonb("options").$type<Record<string, unknown>>().notNull().default({}),
    proxy: boolean("proxy").notNull().default(false),
    headerRules: jsonb("header_rules").$type<RemoteRule[]>().notNull().default([]),
    queryRules: jsonb("query_rules").$type<RemoteRule[]>().notNull().default([]),
    secretCiphertext: bytea("secret_ciphertext"),
    secretUpdatedAt: timestamp("secret_updated_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    // Only a proxied layer can hold a secret (D-093).
    check("remote_sources_secret_needs_proxy", sql`${t.proxy} or ${t.secretCiphertext} is null`),
  ],
);

/**
 * What a team may do with a layer (D-083, D-165): one row per team, layer
 * and action. row_filter is a row rule (D-084, packages/schemas/rules), set
 * only while the layer is live and private (D-086); null means the whole layer.
 */
export const permissions = karta.table(
  "permissions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    teamId: uuid("team_id")
      .notNull()
      .references((): AnyPgColumn => teams.id, { onDelete: "cascade" }),
    layerId: uuid("layer_id")
      .notNull()
      .references((): AnyPgColumn => layers.id, { onDelete: "cascade" }),
    action: permissionAction("action").notNull(),
    rowFilter: jsonb("row_filter"),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("permissions_team_layer_action_key").on(t.teamId, t.layerId, t.action),
    index("permissions_layer_idx").on(t.layerId),
  ],
);

/**
 * One-time links an admin hands over (D-082): an invite sets the first
 * password, a reset a new one. Only the SHA-256 of the token is stored.
 */
export const invitations = karta.table(
  "invitations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references((): AnyPgColumn => users.id, { onDelete: "cascade" }),
    kind: invitationKind("kind").notNull(),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdBy: uuid("created_by").references((): AnyPgColumn => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("invitations_token_hash_key").on(t.tokenHash),
    index("invitations_user_idx").on(t.userId),
  ],
);

export const users = karta.table(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    email: text("email").notNull(),
    emailVerified: boolean("email_verified").notNull().default(false),
    image: text("image"),
    // One of the four fixed roles (D-165); no default, so every insert says which.
    role: userRole("role").notNull(),
    status: userStatus("status").notNull().default("active"),
    // The password they were given is temporary (D-259): until they choose their
    // own, /api lets them do nothing else.
    mustChangePassword: boolean("must_change_password").notNull().default(false),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("users_email_key").on(t.email),
    // As the API takes it (D-223): lists repeat names, so none may be huge.
    check("users_name_length", sql`char_length(${t.name}) <= 100`),
  ],
);

// A map shared with a team (D-133). `grants`: an admin made it, so only admins
// change the map; an owner's share grants nothing. `grantedLayerIds` (D-168): the
// layers the team reads whole through the map. A permission given to the team takes
// its layer out, so losing that permission never opens the layer through the map.
export const mapTeams = karta.table(
  "map_teams",
  {
    mapId: uuid("map_id")
      .notNull()
      .references(() => maps.id, { onDelete: "cascade" }),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    grants: boolean("grants").notNull(),
    grantedLayerIds: uuid("granted_layer_ids").array().notNull().default(sql`'{}'::uuid[]`),
    createdBy: uuid("created_by").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.mapId, t.teamId] }),
    index("map_teams_team_id_idx").on(t.teamId),
  ],
);

export const sessions = karta.table(
  "sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    token: text("token").notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("sessions_token_key").on(t.token),
    index("sessions_user_id_idx").on(t.userId),
  ],
);

export const accounts = karta.table(
  "accounts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
    scope: text("scope"),
    // Password hash for the email-and-password provider.
    password: text("password"),
    ...timestamps,
  },
  (t) => [
    index("accounts_user_id_idx").on(t.userId),
    // One person per account at the provider, and one account of a type per person,
    // also when two first sign-ins race (D-194).
    uniqueIndex("accounts_provider_account_idx").on(t.providerId, t.accountId),
    uniqueIndex("accounts_provider_user_idx").on(t.providerId, t.userId),
  ],
);

export const verifications = karta.table(
  "verifications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ...timestamps,
  },
  (t) => [index("verifications_identifier_idx").on(t.identifier)],
);

// --- API keys (D-072) ----------------------------------------------------------

/**
 * Read-only keys for the tile path: a map key reads one map's layers, a
 * personal key reads what its user's teams can read. Resolved from the catalog
 * cache by hash (D-044); only the SHA-256 of the whole key is stored.
 */
export const apiKeys = karta.table(
  "api_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    kind: apiKeyKind("kind").notNull(),
    // Map keys only.
    mapId: uuid("map_id").references(() => maps.id, { onDelete: "cascade" }),
    // Who made it; a personal key reads as this user. Null once the user is
    // deleted: map keys keep working, a personal key without a user reads nothing.
    userId: uuid("user_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    // The visible part of `karta_<prefix>_<secret>`, for lists and logs.
    prefix: text("prefix").notNull(),
    // Hex SHA-256 of the whole key.
    keyHash: text("key_hash").notNull(),
    // Fixed when the key is made.
    access: apiKeyAccess("access").notNull().default("read"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    // Written now and then, never per request (keys/usage.ts): up to 10 minutes behind.
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("api_keys_key_hash_key").on(t.keyHash),
    uniqueIndex("api_keys_prefix_key").on(t.prefix),
    index("api_keys_map_id_idx").on(t.mapId),
    index("api_keys_user_id_idx").on(t.userId),
    check("api_keys_kind_map", sql`(${t.kind} = 'map') = (${t.mapId} is not null)`),
    // At most a year ahead, which the service checks.
    check(
      "api_keys_write",
      sql`${t.access} = 'read' or (${t.kind} = 'personal' and ${t.expiresAt} is not null)`,
    ),
  ],
);

// --- Audit log ---------------------------------------------------------------

/**
 * Who changed what through the admin API (D-145). One row per successful
 * change, written just after the request by a middleware on /api, best effort.
 * The worker's cleanup task deletes rows older than KARTA_AUDIT_RETENTION_DAYS.
 */
export const auditEvents = karta.table(
  "audit_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    actorId: uuid("actor_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    // The actor's email at the time, kept when the user is deleted.
    actorLabel: text("actor_label"),
    // The API key it was made with, as it was then (D-173); null for a session.
    keyName: text("key_name"),
    keyPrefix: text("key_prefix"),
    // create, update, delete, sign_in, or another verb a route sets.
    action: text("action").notNull(),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id"),
    title: text("title"),
    method: text("method").notNull(),
    // The Hono route pattern, e.g. /api/layers/:id.
    route: text("route").notNull(),
    status: integer("status").notNull(),
    details: jsonb("details"),
  },
  (t) => [
    index("audit_events_at_idx").on(t.at),
    index("audit_events_entity_type_at_idx").on(t.entityType, t.at),
    index("audit_events_actor_id_at_idx").on(t.actorId, t.at),
  ],
);

// --- Automation --------------------------------------------------------------

/** How a layer keeps its data up to date by itself (D-176). At most one per layer. */
export const layerSchedules = karta.table(
  "layer_schedules",
  {
    layerId: uuid("layer_id")
      .primaryKey()
      .references((): AnyPgColumn => layers.id, { onDelete: "cascade" }),
    // Where an uploaded layer's file comes from; null for a registered table,
    // which is refreshed where it is.
    url: text("url"),
    // One request header for the address, its value encrypted (secrets.ts).
    headerName: text("header_name"),
    secretCiphertext: bytea("secret_ciphertext"),
    // An admin set this address on an internal host, which
    // KARTA_PROXY_ALLOW_PRIVATE allows. False for one that anyone could set.
    addressByAdmin: boolean("address_by_admin").notNull().default(false),
    // Null: only when someone asks. Times are UTC; the weekday is ISO's, Monday 1.
    every: scheduleEvery("every"),
    atMinute: smallint("at_minute").notNull().default(0),
    atHour: smallint("at_hour").notNull().default(0),
    onWeekday: smallint("on_weekday").notNull().default(1),
    // False: turned off, by a person or after too many failures in a row.
    enabled: boolean("enabled").notNull().default(true),
    nextRunAt: timestamp("next_run_at", { withTimezone: true }),
    // A run is wanted now: someone asked, or one was given back. No round has taken it yet.
    runRequestedAt: timestamp("run_requested_at", { withTimezone: true }),
    // The run under way; null when there is none. Whoever holds it writes to
    // this row only while it is still theirs.
    runId: uuid("run_id"),
    // The execution that has the run: the last one that claimed it (D-185). Null
    // until one has.
    runToken: uuid("run_token"),
    // Which attempt of Hatchet's that is, from 0: an earlier one that wakes late
    // doesn't take the run back.
    runAttempt: integer("run_attempt"),
    // The run in Hatchet; null until it is stored, or when a crash came between.
    hatchetRunId: text("hatchet_run_id"),
    // The run under way, or the one wanted, was asked for by a person.
    runByHand: boolean("run_by_hand").notNull().default(false),
    // When the replica that fetches last said so. An old one is a run that died.
    runSeenAt: timestamp("run_seen_at", { withTimezone: true }),
    // When the last run started, and when it ended.
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    lastEndedAt: timestamp("last_ended_at", { withTimezone: true }),
    lastStatus: scheduleStatus("last_status"),
    // For people; never holds the address or the header.
    lastError: text("last_error"),
    failures: integer("failures").notNull().default(0),
    // The job a run started: the run's outcome is the job's.
    jobId: uuid("job_id").references((): AnyPgColumn => jobs.id, { onDelete: "set null" }),
    // Of the last file a run loaded, to skip one that hasn't changed. They count
    // only while the layer's data comes from that upload: not when its job
    // failed, nor after someone replaced the data by hand.
    fileUploadId: uuid("file_upload_id"),
    etag: text("etag"),
    lastModified: text("last_modified"),
    contentSha256: text("content_sha256"),
    setBy: uuid("set_by").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [
    index("layer_schedules_next_run_at_idx").on(t.nextRunAt).where(sql`${t.enabled}`),
    check("layer_schedules_at_minute", sql`${t.atMinute} between 0 and 59`),
    check("layer_schedules_at_hour", sql`${t.atHour} between 0 and 23`),
    check("layer_schedules_on_weekday", sql`${t.onWeekday} between 1 and 7`),
    check(
      "layer_schedules_header",
      sql`(${t.headerName} is null) = (${t.secretCiphertext} is null) and (${t.headerName} is null or ${t.url} is not null)`,
    ),
  ],
);

/** How a layer is made from other layers (D-253). The layer is an upload layer without a file. */
/** In recipes.last_run, written by the worker. */
export interface RecipeLastRun {
  tools: {
    /** The step's number, from 1. */
    step: number;
    name: string;
    version: string;
    image: string | null;
    manifest_hash: string;
    params: Record<string, unknown>;
    /** The layer of each input but the first; null: not given. */
    inputs: Record<string, string | null>;
    /** Reported by the tool, not checked. */
    used: Record<string, unknown>;
    notes: string[];
  }[];
}
/**
 * The custom tools of this Karta, as the worker found them (D-260, experimental). Only the
 * operator installs one, with KARTA_TOOLS; karta-app reads this and never calls a tool.
 */
export const tools = karta.table(
  "tools",
  {
    name: text("name").primaryKey(),
    // packages/schemas/tools/tool_manifest.schema.json; the last good one, null before it.
    manifest: jsonb("manifest").$type<ToolManifest>(),
    manifestHash: text("manifest_hash"),
    state: text("state").$type<"ok" | "unreachable" | "invalid">().notNull(),
    // Why it can't be used, for people.
    message: text("message"),
    seenAt: timestamp("seen_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [check("tools_state", sql`${t.state} in ('ok', 'unreachable', 'invalid')`)],
);
export const recipes = karta.table(
  "recipes",
  {
    layerId: uuid("layer_id")
      .primaryKey()
      .references((): AnyPgColumn => layers.id, { onDelete: "cascade" }),
    // packages/schemas/recipes/recipe.schema.json
    recipe: jsonb("recipe").$type<Recipe>().notNull(),
    // Make it again when a source's revision changes.
    follow: boolean("follow").notNull().default(true),
    // Whose rights a run uses, and whose storage the result counts for.
    ownerId: uuid("owner_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
    // The revision of each source that the present data was made from, by layer id.
    sourceState: jsonb("source_state").$type<Record<string, number>>().notNull().default({}),
    // Features after the source and after each step of the last run.
    stepCounts: jsonb("step_counts").$type<number[]>().notNull().default([]),
    bytes: bigint("bytes", { mode: "number" }).notNull().default(0),
    madeAt: timestamp("made_at", { withTimezone: true }).notNull().defaultNow(),
    // Why it no longer runs by itself; null while it does.
    stopped: text("stopped").$type<
      "row_rule" | "source_gone" | "no_access" | "tool_gone" | "tool_changed"
    >(),
    // Which custom tools the last run used, and what they reported (D-260); null without one.
    lastRun: jsonb("last_run").$type<RecipeLastRun>(),
    ...timestamps,
  },
  (t) => [
    index("recipes_owner_id_idx").on(t.ownerId),
    check(
      "recipes_stopped",
      sql`${t.stopped} in ('row_rule', 'source_gone', 'no_access', 'tool_gone', 'tool_changed')`,
    ),
  ],
);

/** The layers that a recipe reads. A source that was deleted stays here, by its last title. */
export const recipeSources = karta.table(
  "recipe_sources",
  {
    layerId: uuid("layer_id")
      .notNull()
      .references((): AnyPgColumn => recipes.layerId, { onDelete: "cascade" }),
    sourceLayerId: uuid("source_layer_id").notNull(),
    title: text("title").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.layerId, t.sourceLayerId] }),
    index("recipe_sources_source_layer_id_idx").on(t.sourceLayerId),
  ],
);

/**
 * What a layer still takes of a person's storage after its recipe was removed ("Keep as it
 * is", D-253). It goes with the layer, or when a file replaces its data.
 */
export const keptLayers = karta.table(
  "kept_layers",
  {
    layerId: uuid("layer_id")
      .primaryKey()
      .references((): AnyPgColumn => layers.id, { onDelete: "cascade" }),
    ownerId: uuid("owner_id")
      .notNull()
      .references((): AnyPgColumn => users.id, { onDelete: "cascade" }),
    bytes: bigint("bytes", { mode: "number" }).notNull(),
    ...timestamps,
  },
  (t) => [index("kept_layers_owner_id_idx").on(t.ownerId)],
);

/** When the background work last ran (D-185). One row, made by its migration. */
export const backgroundStatus = karta.table(
  "background_status",
  {
    id: smallint("id").primaryKey().default(1),
    lastRoundAt: timestamp("last_round_at", { withTimezone: true }),
    // When Hatchet last had a karta-worker that takes jobs (D-239).
    workerSeenAt: timestamp("worker_seen_at", { withTimezone: true }),
    // When a replica began the work, for the first time since the last round:
    // one that starts again and again doesn't move it.
    startedAt: timestamp("started_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check("background_status_one_row", sql`${t.id} = 1`)],
);

/** An address that is told what changed (D-177). */
export const webhooks = karta.table("webhooks", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  url: text("url").notNull(),
  // The signing secret, encrypted (secrets.ts); shown once.
  secretCiphertext: bytea("secret_ciphertext").notNull(),
  events: text("events").array().$type<WebhookEvent[]>().notNull(),
  // Only these layers' events; null: every layer's. No foreign key, so that a
  // chosen layer's own deletion is still told. Map events don't look at it.
  layerIds: uuid("layer_ids").array(),
  enabled: boolean("enabled").notNull().default(true),
  // Since when every delivery has failed; null after one that worked.
  failingSince: timestamp("failing_since", { withTimezone: true }),
  // Set when kartaCMS turned it off itself.
  stoppedAt: timestamp("stopped_at", { withTimezone: true }),
  createdBy: uuid("created_by").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
  ...timestamps,
});

/**
 * One message to one webhook, written by triggers in the transaction of the
 * change it tells of. Its id is the message's `webhook-id`.
 */
export const webhookDeliveries = karta.table(
  "webhook_deliveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    webhookId: uuid("webhook_id")
      .notNull()
      .references((): AnyPgColumn => webhooks.id, { onDelete: "cascade" }),
    event: text("event").$type<WebhookEvent | "test">().notNull(),
    // The layer, map or job it is about; null for a test.
    subjectId: uuid("subject_id"),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    status: deliveryStatus("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    responseStatus: integer("response_status"),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("webhook_deliveries_due_idx").on(t.nextAttemptAt).where(sql`${t.status} = 'pending'`),
    index("webhook_deliveries_webhook_id_created_at_idx").on(t.webhookId, t.createdAt),
    index("webhook_deliveries_created_at_idx").on(t.createdAt),
    // Several data changes of a layer that wait to be told are one message.
    uniqueIndex("webhook_deliveries_waiting_key")
      .on(t.webhookId, t.subjectId)
      .where(
        sql`${t.event} = 'layer.data_changed' and ${t.status} = 'pending' and ${t.attempts} = 0`,
      ),
  ],
);
