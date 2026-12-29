/** Shapes of the /api responses the admin panel uses (see apps/karta-app/server/src). */

import type { RasterSettings } from "@karta/job-types";
import type { FieldRules } from "@karta/job-types/form-rules";
import type { LayerInteraction, MapDesign } from "@karta/job-types/map-page";
import type { Below } from "@karta/job-types/map-scene";
import type { RowRule } from "@karta/job-types/row-rule";
import type { CatalogueItem } from "../explore/api.ts";

export type { RasterSettings };

/** What a person may do: one of four fixed roles (D-165). */
export type UserRole = "admin" | "publisher" | "editor" | "viewer";

/** What a role allows (D-165). Ask with `can()` (auth/can.ts), never by the role's name. */
export type Ability = "administer" | "edit_features" | "manage_layers";

/** A team by name: which layers and maps its members work with (D-165). */
export interface TeamRef {
  id: string;
  name: string;
}

/** GET /api/me */
export interface CurrentUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  abilities: Ability[];
  /** The catalogue lists everything public, whatever `listed` says (D-208). */
  listsAll?: boolean;
  /** By name; empty for someone in no team. */
  teams: TeamRef[];
  /** Their password is temporary (D-259): the panel shows only the page to choose their own. */
  mustChangePassword?: boolean;
}

export interface LayerAttribute {
  name: string;
  type: string;
}

/** How numbers and dates are shown (D-158); only the keys that suit the attribute's type apply. */
export interface FieldFormat {
  /** Numbers: 0 to 10 digits after the decimal point. */
  decimals?: number;
  thousands?: boolean;
  prefix?: string;
  suffix?: string;
  date?: "short" | "medium" | "long" | "iso";
}

/** One attribute's presentation (D-158). Absent keys mean the default. */
export interface LayerField {
  name: string;
  label?: string;
  description?: string;
  /** False: left out of popups. It is still in tiles, the API and exports. */
  popup?: boolean;
  format?: FieldFormat;
  /** An http(s) address as a link, an https one as an image (D-159), or text as Markdown (D-189). */
  display?: "link" | "image" | "markdown";
  /** For a link or an image: the address, with `{value}` where the value goes (D-188). */
  template?: string;
  /**
   * What the field asks of an edit (D-180). Whoever only reads the layer gets just
   * the choices that have a label.
   */
  rules?: FieldRules;
}

export type LayerMode = "live" | "cached" | "published";

export interface Layer {
  id: string;
  slug: string;
  kind: "vector" | "raster";
  sourceType: "postgis_table" | "upload" | "remote";
  /** With the three below, null for whoever doesn't manage the layer, and for one without a table (D-220). */
  sourceSchema: string | null;
  sourceTable: string | null;
  geometryColumn: string | null;
  geometryType: string | null;
  srid: number | null;
  primaryKey: string | null;
  attributes: LayerAttribute[];
  /** How attributes are shown, in display order; may name an attribute that is gone (D-158). */
  fields?: LayerField[];
  /** The attribute whose value heads a feature's popup; null: the layer's title. */
  popupTitle?: string | null;
  mode: LayerMode;
  /** How long a cached tile is served before it is drawn again, 60 s to 30 days (D-074). */
  cacheMaxAgeSeconds: number | null;
  /** The build a published layer serves; null unless published (D-078). */
  currentBuildId: string | null;
  revision: number;
  visibility: "public" | "private";
  /** Public, it is in the catalogue and open to search engines (D-208). */
  listed?: boolean;
  title: string;
  description: string | null;
  attribution: string | null;
  licence: string | null;
  /** Catalogue keywords (D-122). Absent from older servers: read as []. */
  keywords?: string[];
  /** Who to ask about the data, free text (D-122). */
  contact?: string | null;
  /** "/pub/thumbnails/<id>", only while the layer is public; else null (D-123). */
  thumbnailUrl?: string | null;
  /** [west, south, east, north] in WGS84. */
  extent: [number, number, number, number] | null;
  minZoom: number;
  maxZoom: number;
  defaultStyleId: string | null;
  /** The upload the layer's data was loaded from; null for registered tables. */
  uploadId: string | null;
  /**
   * For non-admins, how their teams read the layer: whole, or only rows matching a
   * row rule (D-083, D-166). Null or absent for admins, who read everything.
   */
  access?: "whole" | "rows" | null;
  /**
   * Whether the caller may export the layer (D-099). Absent from older servers:
   * the panel then works it out from the user and the layer (exports/formats.ts).
   */
  canExport?: boolean;
  /** The admin's choice of feature id for OGC API Features; null: the primary key (D-089). */
  featureIdColumn?: string | null;
  /** The attribute `datetime` filters on; null: none (D-088). */
  timeAttribute?: string | null;
  /** Text attributes the shared map viewer searches; empty: not searched (D-134). */
  searchAttributes?: string[];
  /** The column features are identified by, or null when none is usable. */
  effectiveFeatureId?: string | null;
  /** Whether features can have photos and PDFs, and only for people who read the layer (D-186). */
  attachments?: { enabled: boolean; private: boolean };
  /**
   * Whether the caller may edit the layer's features now (D-125): an admin, or an Editor or
   * Publisher in a team with `write`, and `editBlock` is null. Absent from older servers: no editing.
   */
  canEdit?: boolean;
  /** Whether the caller may manage it (D-169): an admin, or a Publisher in a team with `manage`. */
  canManage: boolean;
  /** Whether the caller may make it public, or private again (D-170). */
  canMakePublic: boolean;
  /** Whether the caller may download the file it was uploaded as (D-101, D-169). */
  canDownloadOriginal: boolean;
  /** The teams with `manage`: all of them for admins, for others only their own. */
  managedBy: TeamRef[];
  /**
   * The table's size as PostgreSQL last estimated it; null where there is no table or
   * nothing is known. Absent from older servers.
   */
  dataSize?: { features: number; bytes: number } | null;
  /** It is made from other layers (D-253). Absent from older servers. */
  hasRecipe?: boolean;
  /** A team has a row rule on it; only said to who manages the layer. */
  hasRowRules?: boolean;
  /** Why the layer cannot be edited now, for anyone; null when it can (D-125). */
  editBlock?: EditBlock | null;
  /** What an edit may do (D-192); null while `editBlock` is set. Says nothing of the caller: `canEdit` does. */
  editing: LayerEditing | null;
  /**
   * A remote layer's source (D-091). Admins get every field; others only
   * `protocol` and `proxy`. Never the secret itself (D-093).
   */
  remote?: RemoteSource | null;
  /** An uploaded raster's inspection and settings (D-103); absent for other layers. */
  raster?: RasterInfo | null;
  /** An uploaded raster's current build: how its tiles are encoded, and file sizes (D-102). */
  build?: RasterBuildInfo | null;
  createdAt: string;
  updatedAt: string;
}

/** One band of an inspected raster (`layers.raster.inspection.bands`). */
export interface RasterBand {
  /** 1-based. */
  index: number;
  /** GDAL's data type, e.g. "Byte", "Float32". */
  type: string;
  nodata: number | null;
  min: number | null;
  max: number | null;
  mean: number | null;
  colorInterpretation: string | null;
  hasColorTable: boolean;
}

export interface RasterInspection {
  driver: string;
  width: number;
  height: number;
  bands: RasterBand[];
  /** e.g. "EPSG:32748", or a WKT name. */
  crs: string | null;
  /** Pixel size [x, y] in the file's units. */
  resolution: [number, number] | null;
  /** [west, south, east, north] in WGS84. */
  extent4326: [number, number, number, number] | null;
}

/** `layers.raster`, written by the worker (contract "Shared names"). */
export interface RasterInfo {
  inspection: RasterInspection;
  /** The settings the current build used. */
  settings: RasterSettings;
  /** What the worker proposes from the inspection. */
  proposed: RasterSettings;
  /** Data rasters: the encoded band's range. */
  statistics?: { min: number; max: number } | null;
}

/** A data raster's value encoding: value = (R·65536 + G·256 + B) · scale + offset; code 0 is nodata. */
export interface DemEncoding {
  scale: number;
  offset: number;
}

/** `layer.build` of an uploaded raster. */
export interface RasterBuildInfo {
  tileEncoding: "image" | "dem";
  /** Only for `dem`. */
  encoding: DemEncoding | null;
  /** Bytes; null when not known. */
  sizes: { cog: number | null; tiles: number | null };
}

export type RemoteProtocol = "xyz" | "wms" | "vector_xyz" | "tilejson" | "pmtiles";

/** A header or query rule of the proxy. A query rule without a value removes the parameter. */
export interface RemoteRule {
  name: string;
  value?: string;
}

/** `remote_sources.options` (contract "Shared names"), all optional. */
export interface RemoteOptions {
  tileSize?: 256 | 512;
  minZoom?: number;
  maxZoom?: number;
  /** [west, south, east, north] in WGS84. */
  bounds?: [number, number, number, number];
  attribution?: string;
  scheme?: "xyz" | "tms";
  wmsVersion?: "1.3.0" | "1.1.1";
  wmsLayers?: string[];
  wmsStyles?: string[];
  wmsFormat?: string;
  sourceLayers?: string[];
  tileType?: "mvt" | "png" | "jpeg" | "webp";
  /** Another server that may get the secret (D-223). */
  secretOrigin?: string;
}

/** `layer.remote`: admins get all of it, others `protocol` and `proxy` only. */
export interface RemoteSource {
  protocol: RemoteProtocol;
  proxy: boolean;
  url?: string;
  urlTemplate?: string;
  options?: RemoteOptions;
  headerRules?: RemoteRule[];
  queryRules?: RemoteRule[];
  hasSecret?: boolean;
  secretUpdatedAt?: string | null;
}

/** What a connection test found (POST /api/remote/probe). */
export interface RemoteProbe {
  ok: boolean;
  status?: number;
  contentType?: string;
  bytes?: number;
  ms: number;
  message: string;
}

/** A layer of a WMS GetCapabilities. */
export interface WmsLayer {
  name: string;
  title?: string | null;
  /** Style names, or `{name, title}`. */
  styles?: (string | { name: string; title?: string | null })[];
  /** Whether the layer offers EPSG:3857 (or 900913). */
  supports3857?: boolean;
  bounds?: [number, number, number, number] | null;
}

export interface RemoteProbeInput {
  protocol: RemoteProtocol;
  url: string;
  proxy?: boolean;
  headerRules?: RemoteRule[];
  queryRules?: RemoteRule[];
  /** Used for this test only; never stored. */
  secret?: string;
  /** An existing layer: the server uses its stored secret for the test. */
  layerId?: string;
  options?: RemoteOptions;
}

export interface RemoteProbeResult {
  probe: RemoteProbe;
  derived?: {
    kind: "vector" | "raster";
    urlTemplate: string;
    options: RemoteOptions;
    layers?: WmsLayer[];
    sourceLayers?: string[];
    /** WMS: the formats the server offers, if it says (not in the contract). */
    formats?: string[];
  } | null;
}

/** POST /api/layers/remote */
export interface CreateRemoteLayerInput {
  title: string;
  protocol: RemoteProtocol;
  url: string;
  options: RemoteOptions;
  proxy: boolean;
  headerRules: RemoteRule[];
  queryRules: RemoteRule[];
  secret?: string;
}

/** PATCH /api/layers/:id/remote. `secret`: a string replaces it, null removes it, absent keeps it. */
export interface RemoteLayerPatch {
  url?: string;
  options?: RemoteOptions;
  proxy?: boolean;
  headerRules?: RemoteRule[];
  queryRules?: RemoteRule[];
  secret?: string | null;
}

/** The answer to creating or changing a remote layer. `warnings`: a failed test with the proxy off. */
export interface RemoteLayerResponse {
  layer: Layer;
  probe?: RemoteProbe;
  warnings?: string[];
  /** PATCH only: what switching the proxy off, or another server, took away. */
  removed?: ("headerRules" | "queryRules" | "secret")[];
}

export interface SourceTable {
  schema: string;
  table: string;
  kind: "table" | "partitioned_table" | "view" | "materialized_view" | "foreign_table";
  geometryColumns: { name: string; type: string; srid: number }[];
  primaryKey: string[];
  attributes: LayerAttribute[];
  estimatedRows: number;
}

export interface Basemap {
  id: string;
  name: string;
  type: "vector_style" | "raster_tiles";
  url: string;
  attribution: string | null;
  isDefault: boolean;
  /** How many maps chose this basemap explicitly (M4). */
  usedBy?: number;
  /** Its picture (D-198); null for none. */
  thumbnailUrl?: string | null;
}

export interface BasemapInput {
  name: string;
  type: Basemap["type"];
  url: string;
  attribution?: string | null;
}

/** POST /api/basemaps/check when the URL answers as it should. */
export interface BasemapCheck {
  ok: true;
  name?: string;
  attribution?: string;
}

export interface RegisterLayerInput {
  schema: string;
  table: string;
  geometryColumn?: string;
  primaryKey?: string;
  title?: string;
}

export type LayerUpdate = {
  title?: string;
  /** The whole list (D-158); [] clears it. */
  fields?: LayerField[];
  /** The list as it was read: 409 `fields_changed` when it is another now. */
  previousFields?: LayerField[];
  popupTitle?: string | null;
  description?: string | null;
  attribution?: string | null;
  licence?: string | null;
  /** Trimmed, duplicates dropped without regard to case; at most 20 of at most 50 characters. */
  keywords?: string[];
  /** At most 300 characters; empty is null. */
  contact?: string | null;
  visibility?: "public" | "private";
  minZoom?: number;
  maxZoom?: number;
  /** Admin only. `published` is refused (`use_publish`): publishing is `POST /api/layers/:id/publish` (D-078). */
  mode?: LayerMode;
  cacheMaxAgeSeconds?: number;
  /** Admin only. Must be one of `idCandidates`; the primary key is stored as null. */
  featureIdColumn?: string | null;
  /** Admin only. Must be one of `timeCandidates`. */
  timeAttribute?: string | null;
  /** Admin only. At most 10 of `searchCandidates` (D-134). */
  searchAttributes?: string[];
  /** Photos and PDFs on the features (D-186); what is left out stays as it is. */
  attachments?: { enabled?: boolean; private?: boolean };
} & RowRuleDrop;

/** GET /api/layers/:id/feature-settings (admin). */
export interface FeatureSettings {
  featureIdColumn: string | null;
  timeAttribute: string | null;
  effectiveFeatureId: string | null;
  /** Attributes that are NOT NULL with a single-column unique index. */
  idCandidates: string[];
  /** Attributes of kind date, timestamp or timestamptz. */
  timeCandidates: string[];
  /** The text attributes the viewer searches (D-134); absent from older servers. */
  searchAttributes?: string[];
  /** The layer's text attributes: those that can be searchable. */
  searchCandidates?: string[];
}

/**
 * Why a layer's features cannot be edited (D-125): a raster or a remote layer
 * (`not_upload`), no feature id, or a replace is queued or running. A registered table
 * (D-192) is `locked` until an admin unlocks it, and `paused` while something no longer fits.
 */
export type EditBlock =
  "not_upload" | "no_feature_id" | "replace_active" | "locked" | "paused" | "has_recipe";

/** An uploaded layer allows everything; a registered table only changes, to what its owner allows. */
export interface LayerEditing {
  add: boolean;
  delete: boolean;
  shape: boolean;
  /** Fields that are shown and never sent. */
  readOnlyFields: string[];
}

/** One row of GET /api/layers/:id/items (D-090): attributes, the geometry summarised. */
export interface ItemRow {
  id: string | number | null;
  properties: Record<string, unknown>;
  geometryType: string | null;
  /** [west, south, east, north] in WGS84. */
  bbox: [number, number, number, number] | null;
  /** A hash of the whole row, for `If-Match` (D-125). Absent from older servers. */
  etag?: string;
  /** Whether the caller may edit this row (D-166): they may read rows they can't edit. */
  editable: boolean;
}

export type Position = number[];

/** A GeoJSON geometry (RFC 7946), in WGS84. */
export type Geometry =
  | { type: "Point"; coordinates: Position }
  | { type: "MultiPoint"; coordinates: Position[] }
  | { type: "LineString"; coordinates: Position[] }
  | { type: "MultiLineString"; coordinates: Position[][] }
  | { type: "Polygon"; coordinates: Position[][] }
  | { type: "MultiPolygon"; coordinates: Position[][][] }
  | { type: "GeometryCollection"; geometries: Geometry[] };

/** One feature from the item API with its geometry (GET /api/layers/:id/items/:fid, D-125). */
export interface Item {
  id: string | number;
  /** The registered attributes except the geometry column. */
  properties: Record<string, unknown>;
  /** WGS84, 7 decimals. */
  geometry: Geometry | null;
  /** A hash of the whole row; send it as `If-Match` to change or delete the feature. */
  etag: string;
  /** Whether the caller may edit this feature (D-166). */
  editable: boolean;
}

/** GET /api/layers/:id/items/:fid */
export interface ItemAnswer {
  item: Item;
  /** Where attachments are on: which data the feature is of (D-186). */
  data?: string;
}

/** POST /api/layers/:id/items and PATCH /api/layers/:id/items/:fid. */
export interface ItemWriteResult extends ItemAnswer {
  /** The layer's revision after the edit. */
  revision: number;
}

/** DELETE /api/layers/:id/items/:fid. */
export interface ItemDeleteResult {
  revision: number;
}

/** GET /api/layers/:id/items */
export interface ItemPage {
  items: ItemRow[];
  /** Opaque cursors; absent or null at either end. `prev` is null when sorted. */
  next?: string | null;
  prev?: string | null;
  /** PostgreSQL's estimate of the table's rows; null when never analysed. */
  estimatedCount: number | null;
  /** The column rows are identified by; null when there is none. */
  featureId: string | null;
  /** Where attachments are on: which data the rows are of (D-186). */
  data?: string;
  sorting: ItemSorting;
}

/** What the rows can be sorted by now (D-164). */
export interface ItemSorting {
  columns: string[];
  /** Why columns with an order are missing; null when only types without one are. */
  limited: "no_feature_id" | "too_large" | null;
}

/** GET /api/layers/:id/items/count */
export interface ItemCount {
  count: number;
}

/**
 * Sent with a change that removes row rules (D-086): switching to cached, publishing,
 * or making the layer public. Without `dropRowRules`, such a change answers 409
 * `row_rules_present` with the affected `teams`.
 */
export interface RowRuleDrop {
  dropRowRules?: boolean;
  /** Team ids that get whole-layer read instead of losing access (not for public). */
  wholeLayerRead?: string[];
}

/** GET /api/layers/:id/cache: counted from the tile cache when asked (D-075). */
export interface LayerCacheStats {
  tiles: number;
  bytes: number;
  /** Tiles at the layer's current revision and within its maximum age; 0 when not cached. */
  currentTiles: number;
  oldest: string | null;
  newest: string | null;
  /** The newest tile_cache_purge job of the layer. */
  lastPurge: Job | null;
}

/** One PMTiles build of a layer (D-078), from GET /api/layers/:id/builds. */
export interface Build {
  id: string;
  format: "pmtiles" | "cog";
  /** Bytes. */
  size: number;
  minZoom: number;
  maxZoom: number;
  /** [west, south, east, north] in WGS84. */
  bounds: [number, number, number, number] | null;
  /** A raster build's display tiles (PMTiles), in bytes; `size` is then the COG's. */
  tilesSize?: number | null;
  /** The job that made it; null once that job is gone. */
  jobId: string | null;
  createdAt: string;
  /** When another build replaced it, or the layer stopped being published. */
  supersededAt: string | null;
}

/** GET /api/layers/:id/builds (admin only): newest first, at most 20. */
export interface LayerBuilds {
  builds: Build[];
  currentBuildId: string | null;
  /**
   * The newest vector_tile_build (raster_build for a raster) of the layer that is queued or running; else the newest
   * one if it failed or was cancelled after the newest build; else null.
   */
  activeJob: Job | null;
}

/** POST /api/layers/:id/publish */
export type PublishInput = {
  maxZoom?: number;
} & RowRuleDrop;

export interface TileToken {
  token: string;
  expiresAt: string;
  expiresIn: number;
}

/** Limits for uploads, from GET /api/uploads/settings (D-060). */
export interface UploadSettings {
  maxBytes: number;
  /** Files larger than this go up in parts. */
  multipartThreshold: number;
  partSize: number;
  /** Accepted extensions, lower case with the dot, e.g. ".gpkg". */
  extensions: string[];
  /** The vector and raster sets (M12); absent from older servers. */
  vectorExtensions?: string[];
  rasterExtensions?: string[];
}

export type UploadStatus = "pending" | "uploaded" | "processing" | "done" | "failed" | "aborted";

export interface Upload {
  id: string;
  filename: string;
  size: number;
  contentType: string;
  status: UploadStatus;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  uploadedBy: PersonRef | null;
  /** The team it belongs to (D-169); null: none, so only admins see it. */
  team: TeamRef | null;
}

/** An upload in the list and on its page (D-198). */
export interface ShownUpload extends Upload {
  /** The caller may download the file, at `GET /api/uploads/:id/download`. */
  canDownload: boolean;
  /** What keeps it from being deleted; null: nothing. */
  inUse: "layer" | "job" | null;
  /** It counts for the caller's own storage. */
  mine: boolean;
  /** The first layers that use it, of those the caller reads; `layerCount` counts all. */
  layers: LayerRef[];
  layerCount: number;
  /** An earlier file of a layer whose data was replaced (D-258); null: it is not. */
  earlierOf: {
    /** Null: a layer the caller doesn't read. */
    layer: LayerRef | null;
    /** When it is deleted at the earliest; null: it is the one before, and stays. */
    deletedAfter: string | null;
  } | null;
}

export type JobType =
  | "noop"
  | "vector_ingest"
  | "drop_uploaded_table"
  | "sprite_build"
  | "glyph_build"
  | "tile_cache_purge"
  | "vector_tile_build"
  | "cleanup"
  | "export"
  | "raster_build"
  | "layer_fields"
  | "layer_create"
  | "attachment_process"
  | "attachment_import_read"
  | "attachment_import"
  | "recipe_run";
export type JobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";

/** A person named in an answer; the name is null for whoever may not see it (D-220). */
export interface PersonRef {
  id: string;
  name: string | null;
}

export interface Job {
  id: string;
  /** A known JobType, or a newer type this SPA does not know yet. */
  type: JobType | (string & {});
  status: JobStatus;
  /** 0 to 1. */
  progress: number;
  layerId: string | null;
  /** The layers it made, or whose data it loaded. */
  layerIds: string[];
  uploadId: string | null;
  /** In lists: its layer's title, or else its file's name. */
  subject?: string | null;
  /**
   * For a finished vector ingest: `{ tables }`, plus `skipped_features` and maybe `read_as` for a CSV. For a tile-cache purge:
   * `{ deleted, layers }`. For a vector tile build: `{ build_id, size, min_zoom, max_zoom,
   * features }`. For a cleanup: `{ deleted_builds, deleted_orphans, bytes, dropped_tables }`.
   */
  result: {
    tables?: string[];
    deleted?: number;
    layers?: number;
    build_id?: string;
    size?: number;
    min_zoom?: number;
    max_zoom?: number;
    features?: number;
    deleted_builds?: number;
    deleted_orphans?: number;
    dropped_tables?: number;
    deleted_thumbnails?: number;
    /** A cleanup: icon, sprite and font files nothing used, and those it failed on (D-157). */
    deleted_asset_files?: number;
    asset_errors?: number;
    bytes?: number;
    /** A CSV ingest: the rows left out because they had no coordinates (D-119). */
    skipped_features?: number;
    /** A CSV ingest: the encoding guessed for a file that is not UTF-8 (`windows-1252`). */
    read_as?: string;
    /** An ingest: its team was deleted during the upload, so its layers are for admins only (D-169). */
    team_gone?: boolean;
    [key: string]: unknown;
  } | null;
  error: string | null;
  attempts: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  createdBy: PersonRef | null;
}

export interface CreateUploadInput {
  filename: string;
  size: number;
  contentType: string;
  /** The team the upload and its layers belong to; only admins may leave it out (D-169). */
  teamId?: string;
  /** The layer whose data the file replaces: only checked here, and sent again at /complete. */
  replaceLayerId?: string;
  /** With `replaceLayerId`: don't refuse for the photos and files that are lost (D-186). */
  dropAttachments?: boolean;
}

/** POST /api/uploads answers one of these. */
export type CreateUploadResponse =
  | { upload: Upload; method: "single"; url: string; headers: Record<string, string> }
  | { upload: Upload; method: "multipart"; partSize: number; partCount: number };

export interface UploadPartUrls {
  parts: { partNumber: number; url: string }[];
}

export interface CompletedPart {
  partNumber: number;
  etag: string;
}

/** POST /api/uploads/:id/complete; `kind` only matters for a .zip (M12). */
export interface CompleteUploadInput {
  parts?: CompletedPart[];
  kind?: "vector" | "raster";
  /** Replace this layer's data with the upload (re-ingest, D-116). */
  replaceLayerId?: string;
  /** Vector replace only: the table in the file to load, when it holds several. */
  sourceTable?: string;
  /** Vector replace only: remove row rules and settings the new columns no longer fit (D-117). */
  allowDroppedColumns?: boolean;
  /** Vector replace only: go ahead although the features' photos and files are lost (D-186). */
  dropAttachments?: boolean;
  /** A CSV only: the SRID of its coordinates, 1–999999; EPSG:4326 when absent (D-119). */
  sourceSrid?: number;
}

export interface CompleteUploadResponse {
  upload: Upload;
  job: Job;
}

/** One file a layer's data came from (`GET /api/layers/:id/files`, D-116). */
export interface LayerFile {
  jobId: string;
  type: "vector_ingest" | "raster_build";
  /** The first load, a later replace, or a raster reprocessed from the same file. */
  action: "load" | "replace" | "reprocess";
  uploadId: string | null;
  filename: string | null;
  size: number | null;
  finishedAt: string;
  /** The newest entry whose upload is the layer's current upload. */
  current: boolean;
}

/** A finished re-ingest's `job.result` (D-117, D-118); every field may be absent. */
export interface ReingestResult {
  tables?: string[];
  replaced_table?: string;
  columns_added?: string[];
  columns_removed?: string[];
  features_before?: number | null;
  features_after?: number | null;
  removed_permissions?: { id: string; team_id: string; action: string }[];
  reset?: ("feature_id_column" | "time_attribute")[];
  style_warnings?: { style_id: string; style_name: string; columns: string[] }[];
  rebuild_job_id?: string | null;
  /** A CSV: the rows left out because they had no coordinates (D-119). */
  skipped_features?: number;
  /** A CSV: the encoding guessed for a file that is not UTF-8 (`windows-1252`). */
  read_as?: string;
  /** A raster replace: where the processing settings came from. */
  settings_source?: "given" | "kept" | "proposed";
}

/** The types a field of an uploaded layer can be made with (D-178). */
export type FieldType = "text" | "integer" | "decimal" | "boolean" | "date" | "datetime";

export interface NewField {
  name: string;
  type: FieldType;
}

/** What a style uses a field for: a colour, size or icon; a label; a filter. */
export type StyleUse = "look" | "height" | "base" | "weight" | "order" | "label" | "filter";

/** GET /api/layers/:id/fields/:name/usage: what renaming or removing a field touches (D-178). */
export interface FieldUsage {
  /** With what each style uses the field for (D-229). */
  styles: { id: string; name: string; uses: StyleUse[] }[];
  /** The maps whose filter uses it, of those the caller can open. */
  maps: { id: string; title: string }[];
  /** How many more there are. */
  otherMaps: number;
  /** How many maps have a style of their own for the layer that uses it (D-205). */
  mapStyles: number;
  /** What those use it for, all together. */
  mapStyleUses: StyleUse[];
  mapBlocks: number;
  rowRules: number;
  settings: ("fields" | "search" | "time" | "featureId")[];
}

/** A finished `layer_fields` job's `result` (D-178). */
export interface FieldChangeResult {
  action: "add" | "rename" | "remove";
  name: string;
  new_name?: string;
  /** After a remove: the styles that used the field. */
  style_warnings?: { style_id: string; style_name: string; columns: string[] }[];
  /** The rebuild of a published layer. */
  build_job_id?: string | null;
}

/** POST /api/layers/empty (D-179). */
export interface CreateEmptyLayerInput {
  title: string;
  teamId?: string;
  geometryType: "point" | "line" | "polygon";
  fields: NewField[];
}

/** A reference to a layer: where only a link is needed (D-111). */
export interface LayerRef {
  id: string;
  slug: string;
  title: string;
}

export interface UploadDetail {
  upload: ShownUpload;
  jobs: Job[];
  /** The layers made from the upload, as references (D-111). */
  layers: LayerRef[];
}

/**
 * One MapLibre style layer of a layer style: no `source` or `source-layer` (the
 * style service adds them) and an id that is local to the style.
 */
export interface StyleLayer {
  id: string;
  type: string;
  [key: string]: unknown;
}

/** A stored style document (D-062). `metadata["karta:editor"]` holds the visual editor's model. */
export interface StyleSpec {
  layers: StyleLayer[];
  metadata?: Record<string, unknown>;
}

export interface Style {
  id: string;
  layerId: string;
  name: string;
  spec: StyleSpec;
  isDefault: boolean;
  /** How many maps chose this style (M4). */
  usedBy?: number;
  createdAt: string;
  updatedAt: string;
}

/** GET /api/layers/:id/attributes/:name/stats */
export interface AttributeStats {
  attribute: LayerAttribute;
  count: number;
  nulls: number;
  /** The 50 most common values, most common first. */
  values: { value: string | number | boolean | null; count: number }[];
  /** Only for numeric attributes. `breaks` are the `classes - 1` edges between classes. */
  numeric?: {
    min: number;
    max: number;
    breaks: { equalInterval: number[]; quantile: number[] };
  };
}

export interface Icon {
  id: string;
  name: string;
  createdAt: string;
}

/** A sprite set (D-063). In styles its icons are `karta-<slug>:<icon name>`. */
export interface SpriteSet {
  id: string;
  name: string;
  slug: string;
  revision: number;
  /** Icons are built recolourable, as signed distance fields (D-149). */
  sdf: boolean;
  built: boolean;
  /** Public base URL of the current build, without extension; null until built. */
  spriteUrl: string | null;
  icons: Icon[];
  /** The latest sprite_build job of the set. */
  job: Job | null;
}

/** One entry of a sprite sheet's JSON index. */
export interface SpriteEntry {
  x: number;
  y: number;
  width: number;
  height: number;
  pixelRatio?: number;
  /** The image is a signed distance field: a style can colour it (D-149). */
  sdf?: boolean;
}

/** A font for labels (D-064): bundled ones have no id. */
export interface Font {
  id: string | null;
  /** The font-stack name; null until an uploaded font is built. */
  name: string | null;
  builtIn: boolean;
  status: "ready" | "pending" | "failed";
  error: string | null;
  filename: string | null;
  job: Job | null;
}

/** A map's saved initial view; null on the map means "fit to the layers". */
export interface MapView {
  center: [number, number];
  zoom: number;
  bearing: number;
  pitch: number;
}

/** One layer of a map, as sent in a save. */
export interface MapLayerInput {
  layerId: string;
  /** null: the layer's default style. */
  styleId: string | null;
  visible: boolean;
  /** 0 to 1. */
  opacity: number;
  /** The map's group it stands in (D-174); null for none. */
  groupId: string | null;
  /** The rows the map shows of it (D-175), for display only; null for all. */
  filter: RowRule | null;
  /** What a click on its features and the pointer over them do (D-206); null: a popup with the fields. */
  interaction: LayerInteraction | null;
  /** A style of this map alone (D-205), drawn instead of `styleId`; null for none. */
  style: StyleSpec | null;
  /** Under the basemap's names or buildings (D-205); null: above all of it. */
  below: Below | null;
}

/** A group of a map's layers (D-174). Its layers stand next to each other in the order. */
export interface MapGroup {
  id: string;
  title: string;
  /** The viewer starts with the group folded. */
  folded: boolean;
}

/** One layer of a map, as the server answers it (with read-only conveniences). */
export interface MapLayer extends MapLayerInput {
  /** Why the saved filter no longer works: the layer then draws nothing on the map (D-175). */
  filterProblem: string | null;
  /** The map is public but doesn't open this layer: visitors don't see it (D-170). */
  closed: boolean;
  /** Null but for `id` and `visibility` when the map's owner can't read the layer any more. */
  layer: Pick<Layer, "id" | "visibility"> & {
    slug: string | null;
    title: string | null;
    geometryType: string | null;
    kind: Layer["kind"] | null;
  };
  /** The chosen style's name, or the default's. */
  styleName: string | null;
}

export type MapVisibility = "public" | "private";

/** A map (D-067, D-068). `layers` is in drawing order: index 0 is drawn first (bottom). */
export interface KartaMap {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  /** null with noBasemap false: the instance default. */
  basemapId: string | null;
  noBasemap: boolean;
  /** Changed only by POST /api/maps/:id/visibility, never by the draft's Save (M5). */
  visibility: MapVisibility;
  /** Public, it is in the catalogue and open to search engines (D-208). */
  listed?: boolean;
  /** An admin made it private: only an admin can make it public again (D-208). */
  takenDown?: boolean;
  /** Map keys of this map that are active now (M5). */
  activeKeyCount: number;
  view: MapView | null;
  revision: number;
  /** The owner; null once the owner was deleted (D-111). */
  owner: { id: string; name: string } | null;
  /** Whether the caller may edit the map (D-085): admins always, others their own maps. */
  canEdit?: boolean;
  /** `canEdit` is false only because of `closed` layers: the owner may save without them (D-170). */
  canEditWithoutClosed: boolean;
  /** Whether the caller may make it public, or private again (D-170). */
  canMakePublic: boolean;
  /**
   * The teams it is shared with (D-133): all of them for admins and the owner,
   * only the caller's own for another reader. Absent from older servers: [].
   */
  teams?: MapTeamRef[];
  /** Catalogue keywords (D-122). Absent from older servers: read as []. */
  keywords?: string[];
  /** "/pub/thumbnails/<id>", only while the map is public; else null (D-123). */
  thumbnailUrl?: string | null;
  /** The same picture for the panel, whatever the visibility (D-152); null for none. */
  panelThumbnailUrl?: string | null;
  /** Someone chose the picture, so a save in the editor keeps it (D-230). Absent: false. */
  thumbnailChosen?: boolean;
  layers: MapLayer[];
  /** In no particular order: a group stands where its layers do. */
  groups: MapGroup[];
  /** How its page looks (D-202); null: as a map without a design. */
  design: MapDesign | null;
  createdAt: string;
  updatedAt: string;
}

/** An earlier version of a map (D-217): GET /api/maps/:id/versions. */
export interface MapVersion {
  id: string;
  name: string | null;
  createdAt: string;
  /** Null: changed outside the editor, or by someone since deleted. */
  by: { id: string; name: string } | null;
  /** The newest version, while the map is still as it says. */
  current: boolean;
}

export interface MapVersionsPage {
  versions: MapVersion[];
  /** The cursor of the next page; null on the last. */
  next: string | null;
}

/** What a restore could not bring back: how many layers and styles, and whether the basemap. */
export interface MapVersionLeftOut {
  layers: number;
  styles: number;
  basemap: boolean;
}

/** POST /api/maps/:id/versions/:versionId/restore. */
export interface MapRestoreResult {
  map: KartaMap;
  leftOut: MapVersionLeftOut;
}

/** A team a map is shared with (D-133). */
export interface MapTeamRef {
  id: string;
  name: string;
  /** An admin shared it: the team reads the map's layers it has no permission on, through the map. */
  grants: boolean;
}

/** A map's layer by name; the title is null when the map's owner can't read it any more. */
export interface NamedLayer {
  id: string;
  title: string | null;
}

/** GET /api/maps/:id/teams: a team the map may be shared with (D-133). */
export interface MapTeamChoice {
  id: string;
  name: string;
  /** Null: not shared; else whether the share grants (an admin made it). */
  shared: { grants: boolean } | null;
  /** The map's layers it reads only through this map, because an admin's share grants them (D-168). */
  granted: NamedLayer[];
  /** The map's layers the team can't read on its own. */
  unreadable: NamedLayer[];
}

export type MapSummary = Omit<KartaMap, "layers" | "groups" | "design"> & {
  layerCount: number;
  /** Up to 5, the top one first; without those hidden from the user. */
  layerTitles?: string[];
  basemapName: string | null;
};

/** PUT /api/maps/:id: the editor's whole draft (D-069). */
export interface MapSaveBody {
  revision: number;
  slug: string;
  title: string;
  description: string | null;
  keywords: string[];
  basemapId: string | null;
  noBasemap: boolean;
  view: MapView | null;
  layers: MapLayerInput[];
  groups: MapGroup[];
  design: MapDesign | null;
}

/** A map by name. */
export interface MapRef {
  id: string;
  slug: string;
  title: string;
}

/** A map a layer is on. */
export interface LayerMapRef extends MapRef {
  /** Someone else's: the caller can't delete the layer while it is on it (D-169). */
  blocksDelete: boolean;
  /** A public map that keeps showing the layer when it is private (D-170). */
  opensLayer: boolean;
}

/** GET /api/layers/:id/maps: the maps the caller can open, and how many more there are (D-169). */
export interface LayerMaps {
  maps: LayerMapRef[];
  otherMaps: number;
  /** Those of `otherMaps` that are public and keep showing the layer when it is private (D-170). */
  otherOpening: number;
}

export type ApiKeyKind = "map" | "personal";
export type ApiKeyStatus = "active" | "expired" | "revoked";

/** An API key (D-072). The secret is never listed: it is shown once, when the key is made. */
export type ApiKeyAccess = "read" | "write";

export interface ApiKey {
  id: string;
  name: string;
  kind: ApiKeyKind;
  /** The map of a map key; null for a personal key. */
  map: { id: string; slug: string; title: string } | null;
  /** The owner of a personal key (or who made a map key); null when that user was deleted. */
  user: { id: string; name: string; email: string } | null;
  /** The part of the key after `karta_`, safe to show and log. */
  prefix: string;
  status: ApiKeyStatus;
  /** What a personal key may do on /api, fixed when it is made (D-172); map keys only read. */
  access: ApiKeyAccess;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  /** Up to 10 minutes behind; null when it never was. */
  lastUsedAt: string | null;
}

/** POST /api/maps/:id/keys and POST /api/api-keys: `secret` is the whole key, shown once. */
export interface CreatedApiKey {
  key: ApiKey;
  secret: string;
}

/** The body of both key-creating requests; `access` for personal keys only. */
export interface ApiKeyInput {
  name: string;
  expiresAt?: string | null;
  access?: ApiKeyAccess;
}

/** A user, as admins see them (D-082). */
export interface UserJson {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  teams: TeamRef[];
  /** The team made with their account (D-195). */
  personalTeam: TeamRef | null;
  status: "active" | "disabled";
  /** The user has set a password. */
  hasPassword: boolean;
  /** An unused, unexpired invite link exists. */
  invitePending: boolean;
  /** `password`, and `oidc`, `github` or `oauth2` for the sign-in provider (D-194). */
  signsInWith: string[];
  /** A deletion with their data has begun and is not finished (D-197). */
  deletionStarted: boolean;
  /** Bytes that count for their storage limit (D-196). */
  storageUsed: number;
  createdAt: string;
}

/** GET /api/me/storage (D-196) */
export interface MyStorage {
  used: number;
  /** Of `used`: uploaded files that no layer uses (D-258). */
  unused: number;
  /** After how many days such a file is deleted; null: never. */
  unusedDays: number | null;
  /** Null: no limit. */
  limit: number | null;
  /** What everyone stores together, and the most that may be (D-263); left out: no such limit. */
  installation?: { used: number; limit: number };
}

/** GET /api/storage (D-263), for admins: what the installation stores, in bytes. */
export interface StorageUse {
  /** KARTA_STORAGE_MAX_BYTES; null: no limit. */
  limit: number | null;
  /** Exact: what counts against the limit, the sum of `counted`. */
  used: number;
  counted: { uploads: number; attachments: number; mapPictures: number; madeLayers: number };
  /** Exact: the database's size as PostgreSQL gives it. */
  database: number;
  /** An estimate, from the records: what lies in object storage. */
  objects: {
    uploads: number;
    builds: number;
    replacedBuilds: number;
    exports: number;
    attachments: number;
    attachmentVersions: number;
    mapPictures: number;
  };
}

/** What goes when a person is deleted with their data (D-197): `GET /api/users/:id/data`. */
export interface PersonDataJson {
  /** The deletion has begun; this is what is left. */
  started: boolean;
  team: { id: string; name: string; otherMembers: number } | null;
  layers: {
    id: string;
    slug: string;
    title: string;
    visibility: "public" | "private";
    sourceType: "postgis_table" | "upload" | "remote";
    /** Other teams that read it. */
    readers: string[];
  }[];
  maps: {
    id: string;
    slug: string;
    title: string;
    visibility: "public" | "private";
    /** Map keys that work now. */
    keys: number;
    /** Other teams it is shared with. */
    teams: string[];
  }[];
  files: { id: string; filename: string; size: number; pending: boolean }[];
  fileBytes: number;
  attachments: { count: number; bytes: number };
  /** Jobs that are making new layers; they are cancelled. */
  loading: number;
  exports: number;
  keys: number;
  stays: {
    id: string;
    slug: string;
    title: string;
    reason: "managed" | "unmanaged";
    teams: string[];
  }[];
  /** Maps of other people, or of nobody, that lose layers. */
  otherMaps: {
    id: string;
    slug: string;
    title: string;
    owner: { id: string; name: string } | null;
    layers: { id: string; title: string }[];
  }[];
  fingerprint: string;
}

/** `DELETE /api/users/:id?data=true`: `unfinished` asks for the same request again, with `continue=true`. */
export type PersonDeletion =
  | {
      status: "deleted";
      deleted: { layers: number; maps: number; files: number; fileBytes: number };
    }
  | { status: "unfinished"; left: { layers: number; maps: number; files: number } };

/** A one-time link an admin hands over (D-082): invite (7 days) or password reset (24 hours). */
export interface InviteLink {
  kind: "invite" | "reset";
  url: string;
  expiresAt: string;
}

/**
 * What happened to the email with a new link (D-120): `null` when email is off
 * on the server; the link is in the answer either way.
 */
export type MailDelivery =
  { status: "sent"; to: string } | { status: "failed"; to: string; error: string } | null;

/** POST /api/users */
export interface CreatedUser {
  user: UserJson;
  link: InviteLink;
  delivery: MailDelivery;
}

/** POST /api/users/:id/link */
export interface CreatedLink {
  link: InviteLink;
  delivery: MailDelivery;
}

/** The provider people can sign in with; `type` is also its name for better-auth. */
export interface SsoProvider {
  type: "oidc" | "github" | "oauth2";
  name: string;
  /** Signing in makes an account for someone who has none. */
  createsAccounts: boolean;
}

/** GET /api/health: open, no session needed. `email` is true when the server sends email (D-120). */
export interface HealthJson {
  status: string;
  version: string;
  email: boolean;
  /** Sign-in with a provider (D-137, D-194): its name for the button, or null when off. */
  sso?: SsoProvider | null;
  /** The public catalogue at /explore (D-148): its title, or null when it is off. */
  catalogue?: { title: string | null } | null;
  /** From 30 days before the end of Hatchet's token (D-223); null before. */
  hatchetToken?: { status: "expires_soon" | "expired"; expiresAt: string } | null;
}

/** GET /api/invitations/:token */
export interface InvitationInfo {
  kind: "invite" | "reset";
  name: string;
  email: string;
  expiresAt: string;
}

/** A team, as admins see it (D-165): GET /api/teams. */
export interface TeamJson {
  id: string;
  name: string;
  description: string | null;
  /** Its Publishers may make the layers it manages, and maps of them, public (D-170). */
  canMakePublic: boolean;
  memberCount: number;
  /** Layers it has a permission on. */
  layerCount: number;
  /** Maps shared with it. */
  mapCount: number;
  /** Whose own team it is, made with their account (D-195); null for any other. */
  /** Someone's own team (D-195), also once they are gone. */
  personal: boolean;
  personalUserId: string | null;
  createdAt: string;
}

export interface TeamMember {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  status: UserJson["status"];
}

/** A map shared with a team; `grants`: an admin shared it (D-133). */
export interface TeamMap {
  id: string;
  slug: string;
  title: string;
  grants: boolean;
}

/** GET /api/teams/:id */
export interface TeamDetail extends TeamJson {
  members: TeamMember[];
  maps: TeamMap[];
}

/** A team's read permission on a layer: whole, or rows matching a rule (D-083, D-084). */
export interface PermissionJson {
  id: string;
  teamId: string;
  teamName: string;
  layerId: string;
  layerSlug: string;
  layerTitle: string;
  /** The team may also export the layer (D-099); it needs read, and uses this row rule. */
  export?: boolean;
  /** The team may also edit the layer's features (D-125); it needs read, and uses this row rule. */
  write?: boolean;
  /** The team's Publishers manage the layer (D-169); it needs whole-layer read. */
  manage: boolean;
  rowFilter: RowRule | null;
  /** The rule in words (describeRowRule); null without a rule. */
  rowFilterText: string | null;
  /**
   * False when the rule uses a column the layer's table no longer has (D-132):
   * the team is denied the layer until the rule changes or a refresh removes it.
   */
  ruleFits?: boolean;
  createdAt: string;
  updatedAt: string;
}

/** What a refresh changed in a vector layer's columns (D-132); null for rasters. */
export interface RefreshedColumns {
  added: string[];
  removed: string[];
  retyped: string[];
  geometryTypeChanged: boolean;
  sridChanged: boolean;
  removedPermissions: { id: string; teamId: string; teamName: string; action: string }[];
  /** `feature_id_column`, `time_attribute`: settings reset to none. */
  reset: string[];
  styleWarnings: { styleId: string; styleName: string; columns: string[] }[];
}

/** Why a layer cannot take row rules now (D-086). */
export type RowRulesReason = "not_live" | "public" | "build_active" | "not_vector" | "remote";

/** GET /api/layers/:id/permissions */
export interface LayerPermissions {
  permissions: PermissionJson[];
  rowRules: { allowed: boolean; reason: RowRulesReason | null };
}

/** Export file formats (D-097). */
export type ExportFormat = "gpkg" | "geojson" | "csv" | "shapefile" | "flatgeobuf" | "kml";

/** POST /api/layers/:id/exports (and /estimate). Absent fields: the whole layer, every attribute. */
export interface ExportRequest {
  format: ExportFormat;
  /** `EPSG:<code>`; ignored for GeoJSON and KML, which are always WGS84. */
  crs?: string;
  /** [west, south, east, north] in WGS84. */
  area?: { bbox: [number, number, number, number] };
  /** The filters as one rule (D-163). */
  filter?: RowRule | null;
  attributes?: string[];
}

/** POST /api/layers/:id/exports/estimate */
export interface ExportEstimate {
  /** PostgreSQL's estimate; null when the table was never analysed. */
  estimated: number | null;
  /** With `?exact=true` only. */
  exact?: number;
  /** KARTA_EXPORT_MAX_FEATURES. */
  limit: number;
  /** The configured extra systems, as `EPSG:<code>`; offered in the system list. */
  extraCrs?: string[];
}

/** One export (D-100), from GET /api/exports. Status, progress and error come from its job. */
export interface ExportJson {
  id: string;
  /** Null once the layer was deleted. */
  layer: { id: string; slug: string; title: string } | null;
  format: ExportFormat;
  crs: string;
  filters: RowRule | null;
  /** The filters in words; null without filters. */
  filtersText: string | null;
  /** Null: every attribute. */
  attributes: string[] | null;
  filename: string;
  size: number | null;
  featureCount: number | null;
  status: JobStatus;
  /** 0 to 1. */
  progress: number;
  error: string | null;
  createdAt: string;
  expiresAt: string;
  /** The layer's revision moved on since the export ran. */
  stale: boolean;
  downloadable: boolean;
  /** Why a built export can't be downloaded; null when it can, and while there is no file. */
  downloadBlocked:
    | "expired"
    | "requester_gone"
    | "layer_unavailable"
    | "not_allowed"
    | "access_changed"
    | null;
  /** Who asked for it; in the admin list (`?all=true`). */
  requestedBy?: PersonRef | null;
}

/** PUT /api/{maps|layers|basemaps}/:id/thumbnail (D-123, D-198). */
export interface ThumbnailResponse {
  thumbnailUrl: string | null;
  /** Of a map: whether its picture is one that someone chose (D-230). */
  chosen?: boolean;
}

/** The public catalogue's setting (D-122). A missing row reads as off, with no title or intro. */
export interface CatalogueSetting {
  enabled: boolean;
  /** Everything public is listed, also what no admin listed (D-208). */
  listAll: boolean;
  title: string | null;
  intro: string | null;
  /** The owner's look (D-199). Pictures by name, as `POST …/images/{use}` answered it. */
  name: string | null;
  logo: string | null;
  logoDark: string | null;
  hero: "painting" | "picture" | "plain";
  heroImage: string | null;
  heroShade: number;
  accent: string | null;
  /** Markdown under the list (D-200), ≤ 20,000. */
  about: string | null;
  /** ≤ 4, in order; only public ones are shown. */
  featured: { type: "map" | "layer"; id: string }[];
  /** ≤ 3 and ≤ 8; `https`, `http` or `mailto`. */
  headerLinks: { label: string; url: string }[];
  footerLinks: { label: string; url: string }[];
  signIn: boolean;
}

/** A public map or layer, as the settings get it: with its id. */
export type CatalogueListedItem = CatalogueItem & { id: string };

/** GET and PATCH /api/settings/catalogue (admins). */
export interface CatalogueSettings {
  catalogue: CatalogueSetting;
  /** What the catalogue would list. */
  publicCounts: { maps: number; layers: number };
  /** Those of `catalogue.featured` that are public. */
  featured: CatalogueListedItem[];
}

/** PATCH /api/settings/catalogue. Title ≤ 100, intro ≤ 1000; empty is null. */
export type CatalogueSettingsUpdate = Partial<CatalogueSetting>;

// ---------------------------------------------------------------------------
// Scheduled refresh (D-176)

export type ScheduleEvery = "hour" | "day" | "week";

/** GET /api/layers/:id/schedule, for whoever manages the layer. Times are UTC. */
export interface LayerSchedule {
  /** Where an uploaded layer's file comes from; null for a registered table. */
  url: string | null;
  headerName: string | null;
  /** A header value is stored. It is never sent back. */
  hasHeader: boolean;
  /** Null: only when someone asks. */
  every: ScheduleEvery | null;
  atMinute: number;
  atHour: number;
  /** ISO: Monday 1 to Sunday 7. */
  onWeekday: number;
  enabled: boolean;
  /** Turned off by the server after too many failures in a row. */
  stopped: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  /** When the last run ended; null while one is under way. */
  endedAt: string | null;
  lastStatus: "running" | "ok" | "unchanged" | "failed" | "cancelled" | null;
  lastError: string | null;
  failures: number;
  /** The job the last run started, if any. */
  jobId: string | null;
  setBy: PersonRef | null;
}

/** GET /api/schedules/failures: a layer the caller manages whose last run failed. */
export interface ScheduleFailure {
  layer: { id: string; slug: string; title: string };
  /** When the run ended. */
  endedAt: string;
  error: string | null;
  failures: number;
  stopped: boolean;
  /** Set when it was the job that failed: the same failure is in the jobs list too. */
  jobId: string | null;
}

/** GET /api/background, for admins: whether the background work runs (D-185). */
export interface BackgroundStatus {
  /** When it last ran; null when it never has. */
  lastRoundAt: string | null;
  /** Nothing has run for more than five minutes. */
  stalled: boolean;
  /** When there was last a karta-worker, which does the jobs. */
  workerSeenAt: string | null;
  /** There has been none for more than five minutes: jobs wait. */
  workerStalled: boolean;
}

/** PUT /api/layers/:id/schedule. */
export interface LayerScheduleInput {
  url?: string;
  /**
   * Left out keeps the stored one while the address stays the same, a name
   * alone keeps its value under that name; null removes it.
   */
  header?: { name: string; value?: string } | null;
  every: ScheduleEvery | null;
  atMinute: number;
  atHour: number;
  onWeekday: number;
  enabled: boolean;
}

// ---------------------------------------------------------------------------
// Webhooks (D-177), admins only

export type WebhookEvent =
  | "layer.created"
  | "layer.updated"
  | "layer.data_changed"
  | "layer.deleted"
  | "map.created"
  | "map.updated"
  | "map.deleted"
  | "job.failed";

export type DeliveryStatus = "pending" | "delivered" | "failed";

export interface Webhook {
  id: string;
  name: string;
  url: string;
  events: WebhookEvent[];
  /** Null: every layer. It may name a layer that is gone. Map events don't look at it. */
  layerIds: string[] | null;
  enabled: boolean;
  /** Turned off by the server after failing for days. */
  stopped: boolean;
  stoppedAt: string | null;
  failingSince: string | null;
  lastDelivery: { status: DeliveryStatus; at: string } | null;
  createdAt: string;
  /** Who set it up; null when they were deleted. */
  createdBy: { id: string; name: string | null } | null;
  /** False: that person is no active admin any more, or was deleted (D-224). */
  createdByActiveAdmin: boolean;
}

export interface WebhookInput {
  name: string;
  url: string;
  events: WebhookEvent[];
  layerIds: string[] | null;
}

/** POST /api/webhooks and /:id/rotate-secret: the only answers with the secret. */
export interface WebhookWithSecret {
  webhook: Webhook;
  secret: string;
}

export interface WebhookDelivery {
  id: string;
  event: WebhookEvent | "test";
  /** The layer, map or job it is about; null for a test. */
  subjectId: string | null;
  title: string | null;
  status: DeliveryStatus;
  attempts: number;
  /** Of the last try, as is `error`; both null while one is under way. */
  responseStatus: number | null;
  error: string | null;
  createdAt: string;
  lastAttemptAt: string | null;
  nextAttemptAt: string | null;
}
