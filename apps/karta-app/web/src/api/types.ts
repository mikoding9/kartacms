/** Shapes of the /api responses the admin panel uses (see apps/karta-app/server/src). */

export interface CurrentUser {
  id: string;
  email: string;
  name: string;
  roleId: string;
  roleName: string;
  isAdmin: boolean;
}

export interface LayerAttribute {
  name: string;
  type: string;
}

export interface Layer {
  id: string;
  slug: string;
  kind: "vector" | "raster";
  sourceType: "postgis_table" | "upload" | "remote";
  sourceSchema: string | null;
  sourceTable: string | null;
  geometryColumn: string | null;
  geometryType: string | null;
  srid: number | null;
  primaryKey: string | null;
  attributes: LayerAttribute[];
  mode: "live" | "cached" | "published";
  revision: number;
  visibility: "public" | "private";
  title: string;
  description: string | null;
  attribution: string | null;
  licence: string | null;
  /** [west, south, east, north] in WGS84. */
  extent: [number, number, number, number] | null;
  minZoom: number;
  maxZoom: number;
  defaultStyleId: string | null;
  /** The upload the layer's data was loaded from; null for registered tables. */
  uploadId: string | null;
  createdAt: string;
  updatedAt: string;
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
}

export interface RegisterLayerInput {
  schema: string;
  table: string;
  geometryColumn?: string;
  primaryKey?: string;
  title?: string;
}

export interface LayerUpdate {
  title?: string;
  description?: string | null;
  attribution?: string | null;
  licence?: string | null;
  visibility?: "public" | "private";
  minZoom?: number;
  maxZoom?: number;
}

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
  /** The user id, or null. */
  uploadedBy: string | null;
}

export type JobType =
  "noop" | "vector_ingest" | "drop_uploaded_table" | "sprite_build" | "glyph_build";
export type JobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export interface Job {
  id: string;
  /** A known JobType, or a newer type this SPA does not know yet. */
  type: JobType | (string & {});
  status: JobStatus;
  /** 0 to 1. */
  progress: number;
  layerId: string | null;
  uploadId: string | null;
  /** For a finished vector ingest: `{ layer_ids, tables }`. */
  result: { layer_ids?: string[]; tables?: string[]; [key: string]: unknown } | null;
  error: string | null;
  attempts: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  createdBy: string | null;
}

export interface CreateUploadInput {
  filename: string;
  size: number;
  contentType: string;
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

export interface CompleteUploadResponse {
  upload: Upload;
  job: Job;
}

export interface UploadDetail {
  upload: Upload;
  jobs: Job[];
  layers: Layer[];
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
