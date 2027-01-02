// Generated from apps/karta-app/server/openapi/admin.json. Do not edit; run `pnpm codegen`.

/**
 * Whether the link was emailed to the user (D-120). `null` when email is off on this server. A failed send leaves the link valid: copy it and send it yourself.
 */
export type Delivery =
  | (
      | {
          status: "sent";
          to: string;
        }
      | {
          status: "failed";
          to: string;
          /**
           * A short reason, e.g. "Connection timed out" or the mail server's answer.
           */
          error: string;
        }
    )
  | null;
/**
 * What a number, chart or filter on a map's page shows (D-211).
 */
export type MapBlockData =
  | {
      kind: "number";
      /**
       * How many rows it was worked out from.
       */
      rows: number;
      /**
       * The map draws a published file; these rows are the table's, which can be newer.
       */
      published?: true;
      /**
       * A date as text; null where no row has a value.
       */
      value: number | string | null;
    }
  | {
      kind: "parts";
      /**
       * How many rows it was worked out from.
       */
      rows: number;
      /**
       * The map draws a published file; these rows are the table's, which can be newer.
       */
      published?: true;
      parts: {
        /**
         * Null: the rows without a value.
         */
        value: string | number | boolean | null;
        y: number | null;
        /**
         * The value was shortened, or is a whole number too large for JSON's numbers.
         */
        inexact?: true;
      }[];
      /**
       * The values without a part of their own, taken together.
       */
      rest: {
        values: number;
        y: number | null;
      } | null;
    }
  | {
      kind: "histogram";
      /**
       * How many rows it was worked out from.
       */
      rows: number;
      /**
       * The map draws a published file; these rows are the table's, which can be newer.
       */
      published?: true;
      from: number;
      step: number;
      /**
       * The rows from `from + i × step` up to, not including, the next step.
       */
      counts: number[];
    }
  | {
      kind: "line";
      /**
       * How many rows it was worked out from.
       */
      rows: number;
      /**
       * The map draws a published file; these rows are the table's, which can be newer.
       */
      published?: true;
      every: "day" | "week" | "month" | "year";
      lines: {
        value: string | number | boolean | null;
        rest?: true;
        /**
         * The first day of each step that has rows, and the measure.
         */
        points: [string, number | null][];
      }[];
    }
  | {
      kind: "range";
      /**
       * How many rows it was worked out from.
       */
      rows: number;
      /**
       * The map draws a published file; these rows are the table's, which can be newer.
       */
      published?: true;
      min: number | null;
      max: number | null;
    }
  | {
      kind: "dates";
      /**
       * How many rows it was worked out from.
       */
      rows: number;
      /**
       * The map draws a published file; these rows are the table's, which can be newer.
       */
      published?: true;
      min: string | null;
      max: string | null;
    };

/**
 * Every schema by its name.
 */
export interface ApiSchemas {
  ApiKey: ApiKey;
  Attachment: Attachment;
  AttachmentImport: AttachmentImport;
  AttachmentImportFile: AttachmentImportFile;
  AttachmentImportPreview: AttachmentImportPreview;
  AuditEvent: AuditEvent;
  AuthError: AuthError;
  Basemap: Basemap;
  Delivery: Delivery;
  Error: Error;
  Export: Export;
  Font: Font;
  Job: Job;
  Layer: Layer;
  LayerField: LayerField;
  LayerPermission: LayerPermission;
  LayerRecipe: LayerRecipe;
  LayerRef: LayerRef;
  LayerSchedule: LayerSchedule;
  Map: Map;
  MapBlockData: MapBlockData;
  MapGroup: MapGroup;
  MapLayer: MapLayer;
  MapVersion: MapVersion;
  MapView: MapView;
  Me: Me;
  Person: Person;
  PersonData: PersonData;
  RemoteSource: RemoteSource;
  RemoteSourceSummary: RemoteSourceSummary;
  Sample: Sample;
  SampleRemoval: SampleRemoval;
  ShownUpload: ShownUpload;
  SpriteIcon: SpriteIcon;
  SpriteSet: SpriteSet;
  Stats: Stats;
  Style: Style;
  TableEditing: TableEditing;
  Team: Team;
  TeamDetail: TeamDetail;
  TeamMember: TeamMember;
  Upload: Upload;
  User: User;
  Webhook: Webhook;
  WebhookDelivery: WebhookDelivery;
}
/**
 * An API key. The secret is shown once, when the key is made, and never again.
 */
export interface ApiKey {
  id: string;
  name: string;
  /**
   * map: reads one map and its layers; personal: acts as its user, within `access`.
   */
  kind: "map" | "personal";
  map: {
    id: string;
    slug: string;
    title: string;
  } | null;
  user: {
    id: string;
    name: string;
    email: string;
  } | null;
  /**
   * The start of the key, to recognise it.
   */
  prefix: string;
  /**
   * What a personal key may do on /api: read what its user reads, or also change it (D-172). Map keys only read.
   */
  access: "read" | "write";
  status: "active" | "expired" | "revoked";
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  /**
   * When it was last used, up to 10 minutes behind; null if it never was.
   */
  lastUsedAt: string | null;
}
/**
 * A photo or PDF on a feature (D-186), as the caller sees it.
 */
export interface Attachment {
  id: string;
  /**
   * From the content; null until the file was looked at.
   */
  kind: ("image" | "pdf") | null;
  /**
   * pending: being sent; processing: being looked at; ready; failed: refused, `error` says why. Only who may edit the feature sees others than ready ones.
   */
  status: "pending" | "processing" | "ready" | "failed";
  /**
   * Null for a photo, unless the caller may edit the feature.
   */
  filename: string | null;
  caption: string | null;
  /**
   * Bytes of the file as it came.
   */
  size: number;
  /**
   * Of the photo as it came, upright.
   */
  width: number | null;
  height: number | null;
  /**
   * A signed address of a photo, 400 pixels on the long side, as WebP without metadata; it works for a few minutes. Else null.
   */
  small: string | null;
  /**
   * A signed address of the same with 2000 pixels; it works for a few minutes. Else null.
   */
  large: string | null;
  /**
   * A signed address of a PDF, as a download; it works for a few minutes. Else null.
   */
  file: string | null;
  /**
   * For who may edit the feature.
   */
  error: string | null;
  createdAt: string;
  /**
   * For who may edit the feature; null once that person is deleted.
   */
  createdBy?: Person | null;
  /**
   * Of a deleted one, with `deleted=true`.
   */
  deletedAt?: string;
  deletedBy?: Person | null;
}
/**
 * Someone who did something. `name` is null when the caller may not see it. Null instead of the object: the system did it, or the person was deleted since.
 */
export interface Person {
  id: string;
  name: string | null;
}
/**
 * Photos and PDFs added to a layer's features from one zip (D-190).
 */
export interface AttachmentImport {
  id: string;
  /**
   * uploading: the zip is being sent; reading: a job lists what is in it; preview: it waits for `start`; importing; done; stopped by a person; failed, `error` says why; undone.
   */
  status:
    "uploading" | "reading" | "preview" | "importing" | "done" | "stopped" | "failed" | "undone";
  filename: string;
  /**
   * Bytes of the zip; null once it is deleted, after the import.
   */
  size: number | null;
  /**
   * What was chosen at the start; else null.
   */
  field: string | null;
  way: ("name_has_value" | "folder_has_value" | "field_has_name") | null;
  /**
   * Which data it is of, as `data` of a feature.
   */
  data: string;
  /**
   * Files of the zip. toAdd: those that were to be added at the start, of which added is the progress; skipped: the feature has it already, or it is in the zip twice; refused: it could not be added; unmatched: left out at the start for another reason; unusable: not a photo or PDF Karta takes; waiting: nothing has happened to it yet, or never did where the import ended early.
   */
  counts: {
    files: number;
    toAdd: number;
    added: number;
    skipped: number;
    refused: number;
    unmatched: number;
    unusable: number;
    waiting: number;
  };
  /**
   * From 0 to 1 while reading or importing; else null.
   */
  progress: number | null;
  error: string | null;
  /**
   * It is over, not for 30 days yet, and some of what it added is there.
   */
  canUndo: boolean;
  /**
   * Null when it can't be undone.
   */
  undoUntil: string | null;
  createdAt: string;
  createdBy: Person | null;
  finishedAt: string | null;
}
/**
 * A file in the zip of an import (D-190).
 */
export interface AttachmentImportFile {
  /**
   * Its place in the zip, which can hold a path twice.
   */
  n: number;
  /**
   * As the zip says.
   */
  path: string;
  size: number;
  /**
   * While the import is a preview: matched, unmatched, several, over_limit, existing, repeated or unusable. Once started, a matched one is waiting, added, refused, existing or repeated; the others stay as they were.
   */
  outcome:
    | "matched"
    | "unmatched"
    | "several"
    | "over_limit"
    | "existing"
    | "repeated"
    | "unusable"
    | "added"
    | "refused"
    | "waiting";
  /**
   * Why it isn't added, for people.
   */
  problem: string | null;
  /**
   * In a preview, the value it was found by. Once started, what the field says now of its feature; null when the feature, the field or the data is gone.
   */
  value: string | null;
  featureId: string | null;
}
/**
 * What an import would do, matched by one field (D-190).
 */
export interface AttachmentImportPreview {
  field: string;
  /**
   * `name_has_value`: the file's name says the field's value, or the folder it lies in; when both do, it must be of the same feature. `folder_has_value`: only the folder counts, for photos numbered in a folder for each feature. `field_has_name`: the field holds the file's name, or several of them.
   */
  way: "name_has_value" | "folder_has_value" | "field_has_name";
  /**
   * Karta chose the field.
   */
  suggested: boolean;
  /**
   * The other ways that would add files by the same field, and how many. Not those that would only add files to the features they go to already.
   */
  others: {
    /**
     * `name_has_value`: the file's name says the field's value, or the folder it lies in; when both do, it must be of the same feature. `folder_has_value`: only the folder counts, for photos numbered in a folder for each feature. `field_has_name`: the field holds the file's name, or several of them.
     */
    way: "name_has_value" | "folder_has_value" | "field_has_name";
    matched: number;
  }[];
  /**
   * matched: files that would be added, to `features` features. Left out: unmatched: no feature; several: more than one feature, a name and a folder of different ones, or two files the field can't tell apart; overLimit: their feature would get too many; existing: their feature has them; repeated: twice in the zip for one feature; unusable. The groups add up to `files`.
   */
  counts: {
    files: number;
    matched: number;
    features: number;
    unmatched: number;
    several: number;
    overLimit: number;
    existing: number;
    repeated: number;
    unusable: number;
  };
  /**
   * A doubt, in the way `name_has_value`: matched files whose name is only a number of 1 to 3 digits, in at least two folders, none of which says a feature. In `101/1.jpg` the 1 may be the photo's number and 101 a feature that this layer doesn't have. They would still be added. Else null.
   */
  numbered: {
    files: number;
    example: {
      path: string;
      value: string;
    };
  } | null;
  /**
   * For `start`: which result was agreed to.
   */
  fingerprint: string;
  /**
   * At most 5, of different features.
   */
  examples: {
    path: string;
    /**
     * As the field says it.
     */
    value: string;
    featureId: string;
    /**
     * The feature's popup title; null when the layer has none.
     */
    title: string | null;
  }[];
}
/**
 * One change made through the admin API, a sign-in (D-145), or a password that someone set or changed (D-223).
 */
export interface AuditEvent {
  id: string;
  at: string;
  actor: {
    /**
     * Null once the user is deleted.
     */
    id: string | null;
    /**
     * The actor's email at the time of the change.
     */
    label: string | null;
  } | null;
  /**
   * The API key the change was made with, by its name and prefix then (D-173); kept when the key is gone. Null for a session.
   */
  key: {
    name: string;
    prefix: string;
  } | null;
  /**
   * `create`, `update`, `delete`, `sign_in`, `set_password` (through an invite or reset link), `change_password`, or the action a route names, such as `refresh`, `publish`, `cancel` or `set_default`.
   */
  action: string;
  /**
   * The kind of thing changed: `layer`, `map`, `style`, `user`, `team` (`role` before 0.4.0), `api_key`, `upload`, `export`, `job`, `basemap`, `font`, `sprite_set`, `icon`, `feature`, `field`, `permission`, `map_access`, `settings`.
   */
  entityType: string;
  entityId: string | null;
  /**
   * The thing's title or name when the change was made, if known.
   */
  title: string | null;
  method: string;
  /**
   * The route pattern, e.g. `/api/layers/:id`.
   */
  route: string;
  /**
   * The HTTP status of the answer.
   */
  status: number;
  /**
   * More about the change, such as `parent`: the layer a style belongs to.
   */
  details: {
    [k: string]: unknown;
  } | null;
}
/**
 * An error from the sign-in service: `code` is stable, e.g. `INVALID_EMAIL_OR_PASSWORD`.
 */
export interface AuthError {
  code: string;
  message: string;
  [k: string]: unknown;
}
/**
 * A background map: a MapLibre style URL or a raster tile URL template.
 */
export interface Basemap {
  id: string;
  name: string;
  /**
   * vector_style: `url` is a MapLibre style document; raster_tiles: `url` is a tile template with {z}, {x} and {y} (or {-y}).
   */
  type: "vector_style" | "raster_tiles";
  url: string;
  attribution: string | null;
  /**
   * The instance default, used by maps that choose none. Exactly one.
   */
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
  /**
   * `/api/basemaps/<id>/thumbnail?v=<thumbnail id>`, its picture for the admin panel; null for none. A new type or URL removes it.
   */
  thumbnailUrl: string | null;
  /**
   * Maps that chose this basemap.
   */
  usedBy: number;
}
/**
 * An error. `error` is a stable code to branch on; `message` is for people and may change. Some errors add fields, such as the layers or teams concerned.
 */
export interface Error {
  /**
   * A stable code, e.g. `layer_not_found`.
   */
  error: string;
  /**
   * A plain sentence for people.
   */
  message: string;
  [k: string]: unknown;
}
/**
 * A layer written to a file by a job (D-097 to D-100). It expires after a while; the file is then deleted.
 */
export interface Export {
  id: string;
  /**
   * Null once the layer is deleted, or closed to the caller (D-223).
   */
  layer: {
    id: string;
    slug: string;
    title: string;
  } | null;
  format: "gpkg" | "geojson" | "csv" | "shapefile" | "flatgeobuf" | "kml";
  /**
   * `EPSG:<code>`.
   */
  crs: string;
  /**
   * The request's filters, as a rule.
   */
  filters: {
    [k: string]: unknown;
  } | null;
  /**
   * The filters in plain words.
   */
  filtersText: string | null;
  /**
   * Null: all of them.
   */
  attributes: string[] | null;
  /**
   * `<slug>-<date>.<ext>`; `export-<date>.<ext>` when the layer is closed to the caller by now (D-223).
   */
  filename: string;
  /**
   * Bytes; null until it is built.
   */
  size: number | null;
  featureCount: number | null;
  /**
   * Its job's status.
   */
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  /**
   * From 0 to 1.
   */
  progress: number;
  error: string | null;
  jobId: string | null;
  /**
   * Null once the user is deleted.
   */
  requestedBy: Person | null;
  createdAt: string;
  expiresAt: string;
  /**
   * The layer's data changed since the export was made. False when the layer is closed to the caller.
   */
  stale: boolean;
  /**
   * The caller can download it now: it is built, not expired, the caller may still export the layer, and what it was made under is still within what they may read.
   */
  downloadable: boolean;
  /**
   * Why a built export can't be downloaded; null when it can, and while it is not built. `expired`: past `expiresAt` (an expired export is not listed, so this is seldom seen); `requester_gone`: who asked for it is deleted; `layer_unavailable`: the layer is deleted or closed to the caller, without saying which; `not_allowed`: the caller may no longer export the layer; `access_changed`: the caller's access rule no longer covers what the export was made under.
   */
  downloadBlocked:
    ("expired" | "requester_gone" | "layer_unavailable" | "not_allowed" | "access_changed") | null;
}
/**
 * A font styles can name in `text-font`: bundled with Karta, or uploaded.
 */
export interface Font {
  /**
   * Null for a bundled font.
   */
  id: string | null;
  /**
   * The font-stack name, read from the file; null until the build has run.
   */
  name: string | null;
  builtIn: boolean;
  status: "ready" | "pending" | "failed";
  error: string | null;
  filename: string | null;
  /**
   * The font's latest glyph build job.
   */
  job: Job | null;
}
/**
 * A background job. Karta owns the record (rule 8): its status, progress and result are the source of truth.
 */
export interface Job {
  id: string;
  /**
   * What the job does; the payload schema of the same name is in packages/schemas/jobs.
   */
  type:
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
    | "recipe_run"
    | "layer_fields"
    | "layer_create"
    | "attachment_process"
    | "attachment_import_read"
    | "attachment_import";
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  /**
   * From 0 to 1.
   */
  progress: number;
  /**
   * The layer it works on. For one that makes several layers, the first of them; see `layerIds`.
   */
  layerId: string | null;
  /**
   * The layers it made, or whose data it loaded: by `vector_ingest`, `raster_build` and `layer_create`. Empty until there are any, and for other jobs.
   */
  layerIds: string[];
  uploadId: string | null;
  /**
   * Internal: what the job noted, by type; null until it ends. It may change without notice. Use `layerIds` for the layers. After a failed `vector_ingest`, `problem: "coordinate_system"` says that the file names no coordinate system, or one that can't be right: retry the job with `sourceSrid` (D-281).
   */
  result: unknown;
  error: string | null;
  attempts: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /**
   * Who started it; null for the system, and once the person is deleted. Admins see every name, others only their own.
   */
  createdBy: Person | null;
}
/**
 * A layer, as the caller sees it: with how much of it they read and whether they may export and edit it. Every response holding a layer holds this object.
 */
export interface Layer {
  id: string;
  /**
   * Unique; names the layer in /ogc and /pub URLs.
   */
  slug: string;
  kind: "vector" | "raster";
  sourceType: "postgis_table" | "upload" | "remote";
  /**
   * Where the data lies in the database. Null for a layer without a table, and for a caller who doesn't manage the layer (`canManage`).
   */
  sourceSchema: string | null;
  /**
   * Where the data lies in the database. Null for a layer without a table, and for a caller who doesn't manage the layer (`canManage`).
   */
  sourceTable: string | null;
  /**
   * Where the data lies in the database. Null for a layer without a table, and for a caller who doesn't manage the layer (`canManage`).
   */
  geometryColumn: string | null;
  /**
   * Point, MultiPolygon, … or Geometry.
   */
  geometryType: string | null;
  srid: number | null;
  /**
   * Where the data lies in the database. Null for a layer without a table, and for a caller who doesn't manage the layer (`canManage`).
   */
  primaryKey: string | null;
  /**
   * The feature id column (D-089); null: the primary key.
   */
  featureIdColumn: string | null;
  /**
   * The date or timestamp attribute `datetime` filters on (D-088).
   */
  timeAttribute: string | null;
  /**
   * The text attributes the shared map viewer searches (D-134); empty: not searched.
   */
  searchAttributes: string[];
  /**
   * How attributes are shown, in order (D-158). An entry whose attribute is gone stays until the next save, and is to be ignored.
   */
  fields: LayerField[];
  /**
   * The attribute whose value heads a feature's popup (D-158); null: the layer's title. Ignored while the attribute is gone.
   */
  popupTitle: string | null;
  /**
   * Raster layers: the worker's inspection and the build's settings (D-103).
   */
  raster: {
    [k: string]: unknown;
  } | null;
  /**
   * The upload the data came from. Null too for a caller who may not open it: someone who isn't a publisher in its team, nor an admin (D-169).
   */
  uploadId: string | null;
  /**
   * The columns put in tiles as properties, with their PostgreSQL types.
   */
  attributes: {
    name: string;
    type: string;
  }[];
  mode: "live" | "cached" | "published";
  /**
   * Bumped by a re-ingest, a change to tile contents, or a refresh (D-051).
   */
  revision: number;
  cacheMaxAgeSeconds: number | null;
  visibility: "public" | "private";
  /**
   * A public layer is in the catalogue and open to search engines (D-208). Without it, the layer is public for those who know its address.
   */
  listed: boolean;
  title: string;
  description: string | null;
  attribution: string | null;
  licence: string | null;
  /**
   * For search and the catalogue (D-122).
   */
  keywords: string[];
  /**
   * Who to ask about the data (D-122).
   */
  contact: string | null;
  /**
   * [west, south, east, north] in WGS84. Null for a caller under a row rule: it covers every row (D-113).
   */
  extent: number[] | null;
  minZoom: number;
  maxZoom: number;
  /**
   * The build a published layer serves.
   */
  currentBuildId: string | null;
  defaultStyleId: string | null;
  createdAt: string;
  updatedAt: string;
  /**
   * The column OGC API Features and the item API use as feature id; null: none.
   */
  effectiveFeatureId: string | null;
  /**
   * Whether the features can have photos and PDFs (D-186), and whether only signed-in people who read the layer themselves see them: not visitors, map keys or shared maps.
   */
  attachments: {
    enabled: boolean;
    private: boolean;
  };
  /**
   * `/pub/thumbnails/<id>`, relative to the app's URL, or null. It answers only while the layer is public (D-123).
   */
  thumbnailUrl: string | null;
  /**
   * Remote layers only: the source for admins, only the protocol and the proxy flag for others.
   */
  remote?: RemoteSource | RemoteSourceSummary;
  /**
   * Uploaded rasters only: the current build's tile and value encoding and its file sizes, in bytes (D-102, D-103).
   */
  build?: {
    id: string;
    tileEncoding: "image" | "dem";
    encoding: {
      scale: number;
      offset: number;
    } | null;
    minZoom: number;
    maxZoom: number;
    sizes: {
      cog: number;
      tiles: number | null;
    };
  } | null;
  /**
   * `whole`, or `rows` when row rules limit the caller; null for admins.
   */
  access: ("whole" | "rows") | null;
  canExport: boolean;
  /**
   * The caller may edit the layer's features now: an admin, or an editor or publisher in a team with `write`, and `editBlock` is null (D-125).
   */
  canEdit: boolean;
  /**
   * Why the layer cannot be edited now: `not_upload` (a remote or raster layer), `no_feature_id`, `replace_active` (its data is being replaced), or for a registered table `locked` (no admin has allowed it, D-192) and `paused` (the table doesn't allow it any more). `has_recipe`: it is made from other layers (D-253). Null when it can.
   */
  editBlock:
    ("not_upload" | "no_feature_id" | "replace_active" | "locked" | "paused" | "has_recipe") | null;
  /**
   * What can be done with the layer's features (D-192): in a registered table they can be changed, not added or deleted, and some fields or the shape may be read-only. Null with an `editBlock`.
   */
  editing: {
    add: boolean;
    delete: boolean;
    shape: boolean;
    readOnlyFields: string[];
  } | null;
  /**
   * The caller manages the layer (D-169): an admin, or a publisher in a team with `manage` on it.
   */
  canManage: boolean;
  /**
   * The caller may make the layer public, or private again (D-170): an admin, or a publisher in a team that manages it and may make its layers public.
   */
  canMakePublic: boolean;
  /**
   * The teams with `manage` on the layer, by name: all of them for admins, only the caller's own for others.
   */
  managedBy: {
    id: string;
    name: string;
  }[];
  /**
   * The caller may download the uploaded file (`GET /layers/{id}/upload/download`, D-101): an admin, or a publisher in the upload's team who manages every layer made from it. False for a layer that wasn't uploaded.
   */
  canDownloadOriginal: boolean;
  /**
   * The layer's styles, the default first: only in the list, and only with `include=styles` (D-226).
   */
  styles?: Style[];
  /**
   * How large the table of a vector layer is, as PostgreSQL last estimated it (the figures of ANALYZE, never a count). A large layer in `live` mode is slow or empty when seen whole; publishing it makes it fast. Null for raster and remote layers, for a table that was never analysed, a view or a foreign table, and for a caller whom row rules limit.
   */
  dataSize: {
    /**
     * Rows of the table, so features.
     */
    features: number;
    /**
     * What the rows take on disk, without the table's indexes.
     */
    bytes: number;
  } | null;
  /**
   * A team has a row rule on the layer, which caching or publishing it would remove (D-055). Said only to a caller who manages the layer: false for everyone else.
   */
  hasRowRules: boolean;
  /**
   * The layer is made from other layers (D-253), so its features and fields can't be changed here. Part of an experimental feature.
   */
  hasRecipe: boolean;
}
/**
 * How one attribute is shown (D-158). Absent keys mean the default.
 */
export interface LayerField {
  name: string;
  /**
   * Shown in place of the name.
   */
  label?: string;
  description?: string;
  /**
   * False: left out of popups. The attribute is still in tiles, the API and exports (D-158).
   */
  popup?: boolean;
  /**
   * Only the keys that suit the attribute's type.
   */
  format?: {
    /**
     * Numbers: digits after the decimal point.
     */
    decimals?: number;
    /**
     * Numbers: group thousands, the reader's way.
     */
    thousands?: boolean;
    /**
     * Numbers: before the value.
     */
    prefix?: string;
    /**
     * Numbers: after the value, such as " ha". Spaces are kept.
     */
    suffix?: string;
    /**
     * Dates and timestamps.
     */
    date?: "short" | "medium" | "long" | "iso";
  };
  /**
   * `link` and `image`: text that holds an address (D-159), or text and whole numbers with a `template`. `markdown`: text, whose HTML is shown as text (D-189).
   */
  display?: "link" | "image" | "markdown";
  /**
   * With `display` link or image: the address, with `{value}` after the host where the field's value goes, such as `https://photos.example.com/{value}.jpg` (D-188). At most 5 times; https only for an image. Whoever sees the layer sees it, so it must not hold a secret.
   */
  template?: string;
  /**
   * What the field asks of an edit (D-180), on uploaded layers. Whole numbers above 2^53 are sent as text. A caller who neither edits nor manages the layer gets only the `choices` that have a label.
   */
  rules?: {
    /**
     * A value must be given; empty text is none.
     */
    required?: true;
    /**
     * Text and numbers: the only values allowed, at most 200, each with an optional label that popups and tables show in its place.
     */
    choices?: {
      value: string | number;
      label?: string;
    }[];
    /**
     * The least value. Numbers, dates and timestamps (ISO 8601, with a time zone if the field has one).
     */
    min?: string | number;
    /**
     * The greatest value. Numbers, dates and timestamps (ISO 8601, with a time zone if the field has one).
     */
    max?: string | number;
    /**
     * Text: the most characters.
     */
    maxLength?: number;
    /**
     * For a new feature that doesn't say.
     */
    default?: string | number | boolean;
  };
}
/**
 * Where a remote layer's tiles come from (D-091), as admins see it with a session. The secret is never returned: only whether one is set.
 */
export interface RemoteSource {
  protocol: "xyz" | "wms" | "vector_xyz" | "tilejson" | "pmtiles";
  /**
   * The address as given.
   */
  url: string;
  /**
   * The tile URL template derived from it.
   */
  urlTemplate: string;
  options: {
    tileSize?: 256 | 512;
    minZoom?: number;
    maxZoom?: number;
    /**
     * @minItems 4
     * @maxItems 4
     */
    bounds?: [number, number, number, number];
    attribution?: string;
    scheme?: "xyz" | "tms";
    wmsVersion?: "1.3.0" | "1.1.1";
    wmsLayers?: string[];
    wmsStyles?: string[];
    wmsFormat?: string;
    sourceLayers?: string[];
    tileType?: "mvt" | "png" | "jpeg" | "webp";
    /**
     * Another server that may get the secret, as `https://tiles.example.com`: needed when a TileJSON's tiles aren't on the server of its address.
     */
    secretOrigin?: string;
  };
  /**
   * Tiles go through Karta's proxy (D-092).
   */
  proxy: boolean;
  headerRules: {
    name: string;
    /**
     * Absent in a query rule: the parameter is removed.
     */
    value?: string;
  }[];
  queryRules: {
    name: string;
    /**
     * Absent in a query rule: the parameter is removed.
     */
    value?: string;
  }[];
  hasSecret: boolean;
  secretUpdatedAt: string | null;
}
/**
 * What a user who is not an admin, or any API key (D-172), sees of a remote layer's source.
 */
export interface RemoteSourceSummary {
  protocol: "xyz" | "wms" | "vector_xyz" | "tilejson" | "pmtiles";
  proxy: boolean;
}
/**
 * One of a layer's styles: the MapLibre style layers that draw it (D-062).
 */
export interface Style {
  id: string;
  layerId: string;
  name: string;
  /**
   * The style: MapLibre style layers for this layer's source, checked against the assembled style when saved. `metadata["karta:legend"]` holds its legend settings: `title`, `hidden`, and `labels` by row key: `value:<value>`, `other`, `class:<start>`, `nodata`, `layer:<style layer id>` (D-161).
   */
  spec: unknown;
  isDefault: boolean;
  /**
   * How many maps chose this style; they fall back to the default if it is deleted.
   */
  usedBy: number;
  createdAt: string;
  updatedAt: string;
}
/**
 * A team's permission to read a layer, with its row rule and whether the team may also export and edit it.
 */
export interface LayerPermission {
  id: string;
  teamId: string;
  teamName: string;
  layerId: string;
  layerSlug: string;
  layerTitle: string;
  /**
   * Null: the whole layer.
   */
  rowFilter: {
    [k: string]: unknown;
  } | null;
  export: boolean;
  /**
   * The team may also edit the layer's features, within the same row rule (D-125).
   */
  write: boolean;
  /**
   * The team's publishers manage the layer (D-169). Only with the whole layer, never with a row rule.
   */
  manage: boolean;
  /**
   * The rule in plain words.
   */
  rowFilterText: string | null;
  /**
   * False when the row rule no longer fits the layer's columns (D-132): the team is denied the layer until the rule is fixed or a refresh removes it.
   */
  ruleFits: boolean;
  createdAt: string;
  updatedAt: string;
}
/**
 * How a layer is made from other layers (D-253).
 */
export interface LayerRecipe {
  /**
   * The recipe, as `POST /recipes` takes it. A layer that the caller can't open has a made-up id here, the same as in `sources`, and what the recipe says of its fields is left out or replaced by the new names; a filter on them has no conditions. Such a recipe can't be saved again.
   */
  recipe: {
    [k: string]: unknown;
  };
  sources: {
    id: string;
    /**
     * Null for a layer the caller can't open. A deleted one keeps its last title.
     */
    title: string | null;
    /**
     * The caller can open it.
     */
    readable: boolean;
    /**
     * It hasn't changed since the layer was made, as far as Karta knows.
     */
    current: boolean;
  }[];
  /**
   * No source has changed, and none is gone.
   */
  current: boolean;
  /**
   * Make the layer again when a source changes, at most once every 10 minutes. Changes made to a registered table outside Karta are seen only when that layer is refreshed.
   */
  follow: boolean;
  /**
   * Why it is no longer made again by itself: `row_rule` (a team has a row rule on a source), `source_gone` (a source was deleted), `no_access` (the person whose rights it uses can't use a source any more, or was deleted), `tool_gone` (a custom tool is no longer installed), `tool_changed` (a custom tool has changed, and the recipe no longer fits it). Someone with the rights starts it again by saving it or running it.
   */
  stopped: ("row_rule" | "source_gone" | "no_access" | "tool_gone" | "tool_changed") | null;
  /**
   * Whose rights the runs use, and whose storage the data counts for: who made it, saved it or ran it last.
   */
  owner: Person | null;
  /**
   * When the present data was made.
   */
  madeAt: string;
  /**
   * How many features there were in the source and after each step. Empty when the caller can't open the source, or a team has a row rule on it and the caller is no admin.
   */
  stepCounts: number[];
  /**
   * The size of the data.
   */
  bytes: number;
  /**
   * The custom tools that made the present data. `used` and `notes` are what the tool reports itself: Karta doesn't check them, and they are plain text. `params`, `used` and `notes` are empty when the caller can't open all layers of the recipe, and, but for admins, when one is gone or a team has a row rule on it.
   */
  usedTools: {
    /**
     * The step's number, from 1.
     */
    step: number;
    name: string;
    version: string;
    image: string | null;
    manifestHash: string;
    /**
     * With the defaults.
     */
    params: {
      [k: string]: unknown;
    };
    /**
     * The layer of each input but the first; null: not given.
     */
    inputs: {
      [k: string]: string | null;
    };
    /**
     * The values it says that it worked with.
     */
    used: {
      [k: string]: unknown;
    };
    notes: string[];
  }[];
  /**
   * The last time it was made again; null when it never was. `running` from the request until its job has ended. After one that failed the layer keeps its earlier data.
   */
  lastRun: {
    status: "running" | "ok" | "unchanged" | "failed" | "cancelled";
    startedAt: string | null;
    endedAt: string | null;
    error: string | null;
    jobId: string | null;
  } | null;
}
/**
 * A reference to a layer: its id, slug and title. `GET /api/layers/{id}` has the rest.
 */
export interface LayerRef {
  id: string;
  slug: string;
  title: string;
}
/**
 * How a layer keeps its data up to date by itself (D-176).
 */
export interface LayerSchedule {
  /**
   * Null for a registered table.
   */
  url: string | null;
  headerName: string | null;
  /**
   * A header is stored. Its value is never returned.
   */
  hasHeader: boolean;
  /**
   * How often it runs; null: only when someone asks.
   */
  every: ("hour" | "day" | "week") | null;
  atMinute: number;
  atHour: number;
  onWeekday: number;
  enabled: boolean;
  /**
   * Karta turned it off after 10 failures in a row. Saving it turns it on again, and so does a run that works.
   */
  stopped: boolean;
  nextRunAt: string | null;
  /**
   * When the last run started.
   */
  lastRunAt: string | null;
  /**
   * When the last run ended; null while one is under way.
   */
  endedAt: string | null;
  /**
   * running: from the request until its job has ended; ok: new data; unchanged: the file was the same, so nothing was done; failed: the data is as it was, or, on a published layer, loaded without new tiles; cancelled: someone cancelled it, or its job.
   */
  lastStatus: ("running" | "ok" | "unchanged" | "failed" | "cancelled") | null;
  lastError: string | null;
  /**
   * In a row.
   */
  failures: number;
  /**
   * The job of the last run, if it started one.
   */
  jobId: string | null;
  /**
   * Who saved it last. It goes on when they leave.
   */
  setBy: Person | null;
}
/**
 * A saved map: layers in order, bottom first, over a basemap.
 */
export interface Map {
  id: string;
  /**
   * In the map's /pub style URL.
   */
  slug: string;
  title: string;
  description: string | null;
  /**
   * For search and the catalogue (D-122).
   */
  keywords: string[];
  /**
   * `/pub/thumbnails/<id>`, relative to the app's URL, or null. It answers only while the map is public (D-123).
   */
  thumbnailUrl: string | null;
  /**
   * Whether someone chose the picture, in the panel or with `PUT /maps/{id}/thumbnail` (D-230): the editor then keeps it at each save. False for a picture the editor took, and for none.
   */
  thumbnailChosen: boolean;
  /**
   * `/api/maps/<id>/thumbnail?v=<thumbnail id>`: the same picture for the admin panel, whatever the visibility, to whoever may read the map (D-152); null for none, and for a caller who doesn't read every layer of the map whole.
   */
  panelThumbnailUrl: string | null;
  /**
   * The chosen basemap; null for the instance default (or none, see `noBasemap`).
   */
  basemapId: string | null;
  /**
   * The map has no basemap at all.
   */
  noBasemap: boolean;
  visibility: "public" | "private";
  /**
   * A public map is in the catalogue and open to search engines (D-208). Without it, the map opens by its link alone.
   */
  listed: boolean;
  /**
   * An admin made the map private: its owner can't make it public again, only an admin can (D-208).
   */
  takenDown: boolean;
  /**
   * The map's API keys that are neither revoked nor expired. While there is one, only admins change the map.
   */
  activeKeyCount: number;
  view: MapView | null;
  /**
   * Bumped by every change but visibility, keywords alone and the thumbnail. `PUT` names the revision it started from.
   */
  revision: number;
  /**
   * Who made the map; null once they are deleted.
   */
  owner: Person | null;
  /**
   * The teams the map is shared with (D-133), by name. Admins and the owner see them all; another reader only their own teams.
   */
  teams: {
    id: string;
    name: string;
    /**
     * An admin shared it: through the map the team reads whole the layers it had no permission on then, or when an admin added them (D-168). An owner's share grants nothing.
     */
    grants: boolean;
  }[];
  createdAt: string;
  updatedAt: string;
  /**
   * Whether the caller may change the map: an admin, or the owner while it has no active map key (D-113) and no share an admin made (D-133), and it is private or `canMakePublic` is true. An owner may make their map private or delete it whenever no such key or share holds it, also when this is false (D-170).
   */
  canEdit: boolean;
  /**
   * `canEdit` is false, but only because of layers with `closed`: the owner may save the map (`PUT`) without them (D-170).
   */
  canEditWithoutClosed: boolean;
  /**
   * Whether the caller may make the map public (D-170): an admin, or its owner while it has no active map key and no admin's share, if they are a publisher and every layer on it is public, or managed by a team of theirs with `canMakePublic` and free of row rules.
   */
  canMakePublic: boolean;
  layers: MapLayer[];
  /**
   * The groups that hold one of `layers` (D-174), bottom first.
   */
  groups: MapGroup[];
  /**
   * How its page looks (D-202); null: as a map without a design. It names no layer that is closed to the caller; for the map's owner a `closed` block stands for one about such a layer, and goes back with a save (D-223).
   */
  design: {
    version: 1;
    /**
     * Those at the same place stand one after the other, in this order. Absent: Karta's usual page.
     */
    panels?: {
      /**
       * Unique within the design; own CSS can name it as `data-id`.
       */
      id: string;
      /**
       * Where it shows; everywhere by default. An embedded page is also a wide screen or a phone, and what is off there is off in it. With both `desktop` and `phone` false, `embed: true` shows it in embedded pages only, on every width.
       */
      show?: {
        desktop?: boolean;
        phone?: boolean;
        embed?: boolean;
      };
      /**
       * How it looks (D-204). What is absent is as in the panel, or the page.
       */
      look?: {
        background?: string;
        /**
         * By default what reads well on `background`.
         */
        text?: string;
        /**
         * Of buttons, links and what is chosen.
         */
        accent?: string;
        border?: string;
        borderWidth?: number;
        radius?: number;
        shadow?: "none" | "s" | "m" | "l";
        /**
         * Of the background, in percent; less lets the map through.
         */
        opacity?: number;
        /**
         * How much the map behind is blurred.
         */
        blur?: number;
        padding?: number;
        /**
         * Between the blocks of a panel.
         */
        gap?: number;
        /**
         * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
         */
        font?: string;
        /**
         * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
         */
        headingFont?: string;
        fontSize?: number;
      };
      /**
       * For the author, in the editor.
       */
      name?: string;
      place:
        | "top-left"
        | "top"
        | "top-right"
        | "left"
        | "center"
        | "right"
        | "bottom-left"
        | "bottom"
        | "bottom-right"
        | "dock-left"
        | "dock-right"
        | "dock-top"
        | "dock-bottom";
      /**
       * Pixels from the edges it stands at, across and down; 10 by default.
       *
       * @minItems 2
       * @maxItems 2
       */
      offset?: [number, number];
      /**
       * In pixels, 320 by default; `auto`: as its content.
       */
      width?: number | "auto";
      /**
       * In percent of the map's height; its content scrolls beyond it.
       */
      maxHeight?: number;
      /**
       * Above its blocks; lets visitors fold it.
       */
      heading?: string;
      /**
       * Starts folded; needs a heading.
       */
      folded?: boolean;
      /**
       * No background, border or shadow: its blocks stand freely on the map.
       */
      plain?: boolean;
      /**
       * On a phone: in the sheet from below, or at its place. By default the sheet, but at its place when it only has map tools or a scale.
       */
      phone?: "sheet" | "place";
      /**
       * Its order in the sheet, the smallest first; by default as in `panels`.
       */
      phoneOrder?: number;
      blocks: (
        | {
            /**
             * Unique within the design; own CSS can name it as `data-id`.
             */
            id: string;
            /**
             * Where it shows; everywhere by default. An embedded page is also a wide screen or a phone, and what is off there is off in it. With both `desktop` and `phone` false, `embed: true` shows it in embedded pages only, on every width.
             */
            show?: {
              desktop?: boolean;
              phone?: boolean;
              embed?: boolean;
            };
            /**
             * How it looks (D-204). What is absent is as in the panel, or the page.
             */
            look?: {
              background?: string;
              /**
               * By default what reads well on `background`.
               */
              text?: string;
              /**
               * Of buttons, links and what is chosen.
               */
              accent?: string;
              border?: string;
              borderWidth?: number;
              radius?: number;
              shadow?: "none" | "s" | "m" | "l";
              /**
               * Of the background, in percent; less lets the map through.
               */
              opacity?: number;
              /**
               * How much the map behind is blurred.
               */
              blur?: number;
              padding?: number;
              /**
               * Between the blocks of a panel.
               */
              gap?: number;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              font?: string;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              headingFont?: string;
              fontSize?: number;
            };
            type: "title";
            /**
             * Absent: the map's title.
             */
            text?: string;
            size?: "s" | "m" | "l" | "xl";
            align?: "start" | "center" | "end";
          }
        | {
            /**
             * Unique within the design; own CSS can name it as `data-id`.
             */
            id: string;
            /**
             * Where it shows; everywhere by default. An embedded page is also a wide screen or a phone, and what is off there is off in it. With both `desktop` and `phone` false, `embed: true` shows it in embedded pages only, on every width.
             */
            show?: {
              desktop?: boolean;
              phone?: boolean;
              embed?: boolean;
            };
            /**
             * How it looks (D-204). What is absent is as in the panel, or the page.
             */
            look?: {
              background?: string;
              /**
               * By default what reads well on `background`.
               */
              text?: string;
              /**
               * Of buttons, links and what is chosen.
               */
              accent?: string;
              border?: string;
              borderWidth?: number;
              radius?: number;
              shadow?: "none" | "s" | "m" | "l";
              /**
               * Of the background, in percent; less lets the map through.
               */
              opacity?: number;
              /**
               * How much the map behind is blurred.
               */
              blur?: number;
              padding?: number;
              /**
               * Between the blocks of a panel.
               */
              gap?: number;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              font?: string;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              headingFont?: string;
              fontSize?: number;
            };
            type: "text";
            /**
             * Markdown; absent: the map's description. HTML in it is shown as text.
             */
            text?: string;
            /**
             * Makes it a section that folds.
             */
            heading?: string;
            folded?: boolean;
            align?: "start" | "center" | "end";
          }
        | {
            /**
             * Unique within the design; own CSS can name it as `data-id`.
             */
            id: string;
            /**
             * Where it shows; everywhere by default. An embedded page is also a wide screen or a phone, and what is off there is off in it. With both `desktop` and `phone` false, `embed: true` shows it in embedded pages only, on every width.
             */
            show?: {
              desktop?: boolean;
              phone?: boolean;
              embed?: boolean;
            };
            /**
             * How it looks (D-204). What is absent is as in the panel, or the page.
             */
            look?: {
              background?: string;
              /**
               * By default what reads well on `background`.
               */
              text?: string;
              /**
               * Of buttons, links and what is chosen.
               */
              accent?: string;
              border?: string;
              borderWidth?: number;
              radius?: number;
              shadow?: "none" | "s" | "m" | "l";
              /**
               * Of the background, in percent; less lets the map through.
               */
              opacity?: number;
              /**
               * How much the map behind is blurred.
               */
              blur?: number;
              padding?: number;
              /**
               * Between the blocks of a panel.
               */
              gap?: number;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              font?: string;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              headingFont?: string;
              fontSize?: number;
            };
            type: "picture";
            /**
             * As `POST /maps/{id}/images` named it; null until one is chosen.
             */
            image: string | null;
            /**
             * What it shows, for those who can't see it.
             */
            alt?: string;
            /**
             * The most it is high, in pixels.
             */
            height?: number;
            /**
             * `https:`, `http:`, `mailto:`, `tel:`, a path such as `/explore`, or `#filter=…` for the same map with other filters.
             */
            href?: string;
            align?: "start" | "center" | "end";
          }
        | {
            /**
             * Unique within the design; own CSS can name it as `data-id`.
             */
            id: string;
            /**
             * Where it shows; everywhere by default. An embedded page is also a wide screen or a phone, and what is off there is off in it. With both `desktop` and `phone` false, `embed: true` shows it in embedded pages only, on every width.
             */
            show?: {
              desktop?: boolean;
              phone?: boolean;
              embed?: boolean;
            };
            /**
             * How it looks (D-204). What is absent is as in the panel, or the page.
             */
            look?: {
              background?: string;
              /**
               * By default what reads well on `background`.
               */
              text?: string;
              /**
               * Of buttons, links and what is chosen.
               */
              accent?: string;
              border?: string;
              borderWidth?: number;
              radius?: number;
              shadow?: "none" | "s" | "m" | "l";
              /**
               * Of the background, in percent; less lets the map through.
               */
              opacity?: number;
              /**
               * How much the map behind is blurred.
               */
              blur?: number;
              padding?: number;
              /**
               * Between the blocks of a panel.
               */
              gap?: number;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              font?: string;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              headingFont?: string;
              fontSize?: number;
            };
            type: "button";
            label: string;
            action:
              | {
                  type: "link";
                  /**
                   * `https:`, `http:`, `mailto:`, `tel:`, a path such as `/explore`, or `#filter=…` for the same map with other filters.
                   */
                  href: string;
                  newTab?: boolean;
                }
              | {
                  type: "fit";
                }
              | {
                  type: "view";
                  view: string;
                };
            variant?: "filled" | "outline" | "link";
            wide?: boolean;
          }
        | {
            /**
             * Unique within the design; own CSS can name it as `data-id`.
             */
            id: string;
            /**
             * Where it shows; everywhere by default. An embedded page is also a wide screen or a phone, and what is off there is off in it. With both `desktop` and `phone` false, `embed: true` shows it in embedded pages only, on every width.
             */
            show?: {
              desktop?: boolean;
              phone?: boolean;
              embed?: boolean;
            };
            /**
             * How it looks (D-204). What is absent is as in the panel, or the page.
             */
            look?: {
              background?: string;
              /**
               * By default what reads well on `background`.
               */
              text?: string;
              /**
               * Of buttons, links and what is chosen.
               */
              accent?: string;
              border?: string;
              borderWidth?: number;
              radius?: number;
              shadow?: "none" | "s" | "m" | "l";
              /**
               * Of the background, in percent; less lets the map through.
               */
              opacity?: number;
              /**
               * How much the map behind is blurred.
               */
              blur?: number;
              padding?: number;
              /**
               * Between the blocks of a panel.
               */
              gap?: number;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              font?: string;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              headingFont?: string;
              fontSize?: number;
            };
            type: "layers";
            /**
             * Makes it a section that folds.
             */
            heading?: string;
            folded?: boolean;
            /**
             * With each layer's legend, by default.
             */
            legend?: boolean;
            /**
             * Visitors may show and hide the layers, by default.
             */
            switches?: boolean;
            /**
             * The ids of the layers in it; absent: all.
             */
            only?: string[];
          }
        | {
            /**
             * Unique within the design; own CSS can name it as `data-id`.
             */
            id: string;
            /**
             * Where it shows; everywhere by default. An embedded page is also a wide screen or a phone, and what is off there is off in it. With both `desktop` and `phone` false, `embed: true` shows it in embedded pages only, on every width.
             */
            show?: {
              desktop?: boolean;
              phone?: boolean;
              embed?: boolean;
            };
            /**
             * How it looks (D-204). What is absent is as in the panel, or the page.
             */
            look?: {
              background?: string;
              /**
               * By default what reads well on `background`.
               */
              text?: string;
              /**
               * Of buttons, links and what is chosen.
               */
              accent?: string;
              border?: string;
              borderWidth?: number;
              radius?: number;
              shadow?: "none" | "s" | "m" | "l";
              /**
               * Of the background, in percent; less lets the map through.
               */
              opacity?: number;
              /**
               * How much the map behind is blurred.
               */
              blur?: number;
              padding?: number;
              /**
               * Between the blocks of a panel.
               */
              gap?: number;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              font?: string;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              headingFont?: string;
              fontSize?: number;
            };
            type: "legend";
            heading?: string;
            folded?: boolean;
            /**
             * The ids of the layers in it; absent: all.
             */
            only?: string[];
          }
        | {
            /**
             * Unique within the design; own CSS can name it as `data-id`.
             */
            id: string;
            /**
             * Where it shows; everywhere by default. An embedded page is also a wide screen or a phone, and what is off there is off in it. With both `desktop` and `phone` false, `embed: true` shows it in embedded pages only, on every width.
             */
            show?: {
              desktop?: boolean;
              phone?: boolean;
              embed?: boolean;
            };
            /**
             * How it looks (D-204). What is absent is as in the panel, or the page.
             */
            look?: {
              background?: string;
              /**
               * By default what reads well on `background`.
               */
              text?: string;
              /**
               * Of buttons, links and what is chosen.
               */
              accent?: string;
              border?: string;
              borderWidth?: number;
              radius?: number;
              shadow?: "none" | "s" | "m" | "l";
              /**
               * Of the background, in percent; less lets the map through.
               */
              opacity?: number;
              /**
               * How much the map behind is blurred.
               */
              blur?: number;
              padding?: number;
              /**
               * Between the blocks of a panel.
               */
              gap?: number;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              font?: string;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              headingFont?: string;
              fontSize?: number;
            };
            type: "search";
            placeholder?: string;
          }
        | {
            /**
             * Unique within the design; own CSS can name it as `data-id`.
             */
            id: string;
            /**
             * Where it shows; everywhere by default. An embedded page is also a wide screen or a phone, and what is off there is off in it. With both `desktop` and `phone` false, `embed: true` shows it in embedded pages only, on every width.
             */
            show?: {
              desktop?: boolean;
              phone?: boolean;
              embed?: boolean;
            };
            /**
             * How it looks (D-204). What is absent is as in the panel, or the page.
             */
            look?: {
              background?: string;
              /**
               * By default what reads well on `background`.
               */
              text?: string;
              /**
               * Of buttons, links and what is chosen.
               */
              accent?: string;
              border?: string;
              borderWidth?: number;
              radius?: number;
              shadow?: "none" | "s" | "m" | "l";
              /**
               * Of the background, in percent; less lets the map through.
               */
              opacity?: number;
              /**
               * How much the map behind is blurred.
               */
              blur?: number;
              padding?: number;
              /**
               * Between the blocks of a panel.
               */
              gap?: number;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              font?: string;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              headingFont?: string;
              fontSize?: number;
            };
            type: "basemaps";
            heading?: string;
            /**
             * Ids of the basemaps to choose from; the map's own is always one of them.
             */
            basemaps: string[];
          }
        | {
            /**
             * Unique within the design; own CSS can name it as `data-id`.
             */
            id: string;
            /**
             * Where it shows; everywhere by default. An embedded page is also a wide screen or a phone, and what is off there is off in it. With both `desktop` and `phone` false, `embed: true` shows it in embedded pages only, on every width.
             */
            show?: {
              desktop?: boolean;
              phone?: boolean;
              embed?: boolean;
            };
            /**
             * How it looks (D-204). What is absent is as in the panel, or the page.
             */
            look?: {
              background?: string;
              /**
               * By default what reads well on `background`.
               */
              text?: string;
              /**
               * Of buttons, links and what is chosen.
               */
              accent?: string;
              border?: string;
              borderWidth?: number;
              radius?: number;
              shadow?: "none" | "s" | "m" | "l";
              /**
               * Of the background, in percent; less lets the map through.
               */
              opacity?: number;
              /**
               * How much the map behind is blurred.
               */
              blur?: number;
              padding?: number;
              /**
               * Between the blocks of a panel.
               */
              gap?: number;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              font?: string;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              headingFont?: string;
              fontSize?: number;
            };
            type: "views";
            heading?: string;
            /**
             * The ids of the saved views in it; absent: all.
             */
            only?: string[];
            direction?: "column" | "row";
          }
        | {
            /**
             * Unique within the design; own CSS can name it as `data-id`.
             */
            id: string;
            /**
             * Where it shows; everywhere by default. An embedded page is also a wide screen or a phone, and what is off there is off in it. With both `desktop` and `phone` false, `embed: true` shows it in embedded pages only, on every width.
             */
            show?: {
              desktop?: boolean;
              phone?: boolean;
              embed?: boolean;
            };
            /**
             * How it looks (D-204). What is absent is as in the panel, or the page.
             */
            look?: {
              background?: string;
              /**
               * By default what reads well on `background`.
               */
              text?: string;
              /**
               * Of buttons, links and what is chosen.
               */
              accent?: string;
              border?: string;
              borderWidth?: number;
              radius?: number;
              shadow?: "none" | "s" | "m" | "l";
              /**
               * Of the background, in percent; less lets the map through.
               */
              opacity?: number;
              /**
               * How much the map behind is blurred.
               */
              blur?: number;
              padding?: number;
              /**
               * Between the blocks of a panel.
               */
              gap?: number;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              font?: string;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              headingFont?: string;
              fontSize?: number;
            };
            type: "tools";
            tools: (
              | "zoom"
              | "compass"
              | "fit"
              | "locate"
              | "fullscreen"
              | "distance"
              | "area"
              | "download"
            )[];
            direction?: "column" | "row";
          }
        | {
            /**
             * Unique within the design; own CSS can name it as `data-id`.
             */
            id: string;
            /**
             * Where it shows; everywhere by default. An embedded page is also a wide screen or a phone, and what is off there is off in it. With both `desktop` and `phone` false, `embed: true` shows it in embedded pages only, on every width.
             */
            show?: {
              desktop?: boolean;
              phone?: boolean;
              embed?: boolean;
            };
            /**
             * How it looks (D-204). What is absent is as in the panel, or the page.
             */
            look?: {
              background?: string;
              /**
               * By default what reads well on `background`.
               */
              text?: string;
              /**
               * Of buttons, links and what is chosen.
               */
              accent?: string;
              border?: string;
              borderWidth?: number;
              radius?: number;
              shadow?: "none" | "s" | "m" | "l";
              /**
               * Of the background, in percent; less lets the map through.
               */
              opacity?: number;
              /**
               * How much the map behind is blurred.
               */
              blur?: number;
              padding?: number;
              /**
               * Between the blocks of a panel.
               */
              gap?: number;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              font?: string;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              headingFont?: string;
              fontSize?: number;
            };
            type: "scale";
            unit?: "metric" | "imperial";
          }
        | {
            /**
             * Unique within the design; own CSS can name it as `data-id`.
             */
            id: string;
            /**
             * Where it shows; everywhere by default. An embedded page is also a wide screen or a phone, and what is off there is off in it. With both `desktop` and `phone` false, `embed: true` shows it in embedded pages only, on every width.
             */
            show?: {
              desktop?: boolean;
              phone?: boolean;
              embed?: boolean;
            };
            /**
             * How it looks (D-204). What is absent is as in the panel, or the page.
             */
            look?: {
              background?: string;
              /**
               * By default what reads well on `background`.
               */
              text?: string;
              /**
               * Of buttons, links and what is chosen.
               */
              accent?: string;
              border?: string;
              borderWidth?: number;
              radius?: number;
              shadow?: "none" | "s" | "m" | "l";
              /**
               * Of the background, in percent; less lets the map through.
               */
              opacity?: number;
              /**
               * How much the map behind is blurred.
               */
              blur?: number;
              padding?: number;
              /**
               * Between the blocks of a panel.
               */
              gap?: number;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              font?: string;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              headingFont?: string;
              fontSize?: number;
            };
            type: "divider";
            /**
             * A line, by default; false: only space.
             */
            line?: boolean;
            /**
             * In pixels.
             */
            space?: number;
          }
        | {
            /**
             * Unique within the design; own CSS can name it as `data-id`.
             */
            id: string;
            /**
             * Where it shows; everywhere by default. An embedded page is also a wide screen or a phone, and what is off there is off in it. With both `desktop` and `phone` false, `embed: true` shows it in embedded pages only, on every width.
             */
            show?: {
              desktop?: boolean;
              phone?: boolean;
              embed?: boolean;
            };
            /**
             * How it looks (D-204). What is absent is as in the panel, or the page.
             */
            look?: {
              background?: string;
              /**
               * By default what reads well on `background`.
               */
              text?: string;
              /**
               * Of buttons, links and what is chosen.
               */
              accent?: string;
              border?: string;
              borderWidth?: number;
              radius?: number;
              shadow?: "none" | "s" | "m" | "l";
              /**
               * Of the background, in percent; less lets the map through.
               */
              opacity?: number;
              /**
               * How much the map behind is blurred.
               */
              blur?: number;
              padding?: number;
              /**
               * Between the blocks of a panel.
               */
              gap?: number;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              font?: string;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              headingFont?: string;
              fontSize?: number;
            };
            type: "number";
            /**
             * Makes it a section that folds.
             */
            heading?: string;
            folded?: boolean;
            /**
             * The id of a vector layer on the map; its rows are read as its tiles are.
             */
            layer: string;
            /**
             * The number of rows, by default, or something of a field.
             */
            measure?: {
              of: "count" | "sum" | "avg" | "min" | "max";
              /**
               * One of the layer's fields.
               */
              field?: string;
            };
            /**
             * What is in view, by default, or the whole layer.
             */
            rows?: "view" | "all";
            /**
             * With `{value}` where the number goes, such as `{value} parks in view`.
             */
            text?: string;
            decimals?: number;
            size?: "s" | "m" | "l" | "xl";
            align?: "start" | "center" | "end";
          }
        | {
            /**
             * Unique within the design; own CSS can name it as `data-id`.
             */
            id: string;
            /**
             * Where it shows; everywhere by default. An embedded page is also a wide screen or a phone, and what is off there is off in it. With both `desktop` and `phone` false, `embed: true` shows it in embedded pages only, on every width.
             */
            show?: {
              desktop?: boolean;
              phone?: boolean;
              embed?: boolean;
            };
            /**
             * How it looks (D-204). What is absent is as in the panel, or the page.
             */
            look?: {
              background?: string;
              /**
               * By default what reads well on `background`.
               */
              text?: string;
              /**
               * Of buttons, links and what is chosen.
               */
              accent?: string;
              border?: string;
              borderWidth?: number;
              radius?: number;
              shadow?: "none" | "s" | "m" | "l";
              /**
               * Of the background, in percent; less lets the map through.
               */
              opacity?: number;
              /**
               * How much the map behind is blurred.
               */
              blur?: number;
              padding?: number;
              /**
               * Between the blocks of a panel.
               */
              gap?: number;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              font?: string;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              headingFont?: string;
              fontSize?: number;
            };
            type: "chart";
            /**
             * Makes it a section that folds.
             */
            heading?: string;
            folded?: boolean;
            /**
             * The id of a vector layer on the map; its rows are read as its tiles are.
             */
            layer: string;
            /**
             * `bars`, `pie`, `ring` and `stack` have a part for each value of `field`; `histogram` equal steps of a number; `line` a date.
             */
            form: "bars" | "pie" | "ring" | "stack" | "histogram" | "line";
            /**
             * One of the layer's fields.
             */
            field: string;
            /**
             * The number of rows, by default, or something of a field.
             */
            measure?: {
              of: "count" | "sum" | "avg" | "min" | "max";
              /**
               * One of the layer's fields.
               */
              field?: string;
            };
            /**
             * What is in view, by default, or the whole layer.
             */
            rows?: "view" | "all";
            /**
             * The most values that get a part, the largest first; the rest is one part. 10 for bars, else 6.
             */
            limit?: number;
            /**
             * The order of the bars: the largest first, by default, or by their value.
             */
            sort?: "size" | "value";
            /**
             * About how many steps a histogram has, 15 by default: they end at round numbers.
             */
            steps?: number;
            /**
             * The step of a line; by default what suits the dates.
             */
            every?: "day" | "week" | "month" | "year";
            /**
             * A line for each value of this field, 5 at most, and one for the rest.
             */
            by?: string;
            decimals?: number;
            /**
             * A click on a part filters the map by its value, by default.
             */
            clicks?: boolean;
            /**
             * Of all bars, of a histogram, or of a line without `by` (D-233). Absent: Karta's own; for bars, the map's where it gives the values colours.
             */
            color?: string;
            /**
             * Colours for values of `field`, or of `by` in a line (D-233). A value that isn't here has the colour that the map gives it, else one of Karta's own.
             */
            colors?: {
              /**
               * As the chart has it; null: the rows without a value.
               */
              value: string | number | boolean | null;
              color: string;
            }[];
          }
        | {
            /**
             * Unique within the design; own CSS can name it as `data-id`.
             */
            id: string;
            /**
             * Where it shows; everywhere by default. An embedded page is also a wide screen or a phone, and what is off there is off in it. With both `desktop` and `phone` false, `embed: true` shows it in embedded pages only, on every width.
             */
            show?: {
              desktop?: boolean;
              phone?: boolean;
              embed?: boolean;
            };
            /**
             * How it looks (D-204). What is absent is as in the panel, or the page.
             */
            look?: {
              background?: string;
              /**
               * By default what reads well on `background`.
               */
              text?: string;
              /**
               * Of buttons, links and what is chosen.
               */
              accent?: string;
              border?: string;
              borderWidth?: number;
              radius?: number;
              shadow?: "none" | "s" | "m" | "l";
              /**
               * Of the background, in percent; less lets the map through.
               */
              opacity?: number;
              /**
               * How much the map behind is blurred.
               */
              blur?: number;
              padding?: number;
              /**
               * Between the blocks of a panel.
               */
              gap?: number;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              font?: string;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              headingFont?: string;
              fontSize?: number;
            };
            type: "filter";
            /**
             * Makes it a section that folds.
             */
            heading?: string;
            folded?: boolean;
            /**
             * The id of a vector layer on the map; its rows are read as its tiles are.
             */
            layer: string;
            /**
             * One of the layer's fields.
             */
            field: string;
            /**
             * A list of the field's values, two numbers, two dates, or a switch that leaves the rows where the field is true.
             */
            form: "values" | "range" | "dates" | "switch";
            /**
             * Beside the switch; absent: the field's name.
             */
            label?: string;
            /**
             * Other layers that it filters as well, each by a field of its own.
             */
            also?: {
              /**
               * The id of a vector layer on the map; its rows are read as its tiles are.
               */
              layer: string;
              /**
               * One of the layer's fields.
               */
              field: string;
            }[];
          }
        | {
            /**
             * Unique within the design; own CSS can name it as `data-id`.
             */
            id: string;
            /**
             * Where it shows; everywhere by default. An embedded page is also a wide screen or a phone, and what is off there is off in it. With both `desktop` and `phone` false, `embed: true` shows it in embedded pages only, on every width.
             */
            show?: {
              desktop?: boolean;
              phone?: boolean;
              embed?: boolean;
            };
            /**
             * How it looks (D-204). What is absent is as in the panel, or the page.
             */
            look?: {
              background?: string;
              /**
               * By default what reads well on `background`.
               */
              text?: string;
              /**
               * Of buttons, links and what is chosen.
               */
              accent?: string;
              border?: string;
              borderWidth?: number;
              radius?: number;
              shadow?: "none" | "s" | "m" | "l";
              /**
               * Of the background, in percent; less lets the map through.
               */
              opacity?: number;
              /**
               * How much the map behind is blurred.
               */
              blur?: number;
              padding?: number;
              /**
               * Between the blocks of a panel.
               */
              gap?: number;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              font?: string;
              /**
               * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
               */
              headingFont?: string;
              fontSize?: number;
            };
            type: "closed";
          }
      )[];
    }[];
    /**
     * How it looks (D-204). What is absent is as in the panel, or the page.
     */
    look?: {
      background?: string;
      /**
       * By default what reads well on `background`.
       */
      text?: string;
      /**
       * Of buttons, links and what is chosen.
       */
      accent?: string;
      border?: string;
      borderWidth?: number;
      radius?: number;
      shadow?: "none" | "s" | "m" | "l";
      /**
       * Of the background, in percent; less lets the map through.
       */
      opacity?: number;
      /**
       * How much the map behind is blurred.
       */
      blur?: number;
      padding?: number;
      /**
       * Between the blocks of a panel.
       */
      gap?: number;
      /**
       * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
       */
      font?: string;
      /**
       * The name of a bundled font, such as `lora`, or `upload:` and an uploaded font's id.
       */
      headingFont?: string;
      fontSize?: number;
    };
    /**
     * Own CSS for the page and its preview (D-204). It reaches nothing outside the page, and loads only `data:` addresses and pictures that the design's picture blocks show.
     */
    css?: string;
    /**
     * Changes the map's own basemap (D-205), not one that a visitor chooses instead.
     */
    basemap?: {
      groups?: {
        land?: {
          /**
           * What is lighter or darker than the rest of the group stays so.
           */
          color?: string;
          hidden?: boolean;
        };
        water?: {
          /**
           * What is lighter or darker than the rest of the group stays so.
           */
          color?: string;
          hidden?: boolean;
        };
        roads?: {
          /**
           * What is lighter or darker than the rest of the group stays so.
           */
          color?: string;
          hidden?: boolean;
        };
        buildings?: {
          /**
           * What is lighter or darker than the rest of the group stays so.
           */
          color?: string;
          hidden?: boolean;
        };
        borders?: {
          /**
           * What is lighter or darker than the rest of the group stays so.
           */
          color?: string;
          hidden?: boolean;
        };
        names?: {
          /**
           * What is lighter or darker than the rest of the group stays so.
           */
          color?: string;
          hidden?: boolean;
        };
      };
      /**
       * For a basemap of pictures; 0 is as it comes.
       */
      picture?: {
        brightness?: number;
        contrast?: number;
        saturation?: number;
        hue?: number;
      };
    };
    /**
     * Globe, sky, light and 3D terrain (D-205), and the colour behind the map.
     */
    scene?: {
      /**
       * The colour behind the map (D-230): where no basemap covers it, around a globe, and while tiles load. Absent: the page's own.
       */
      background?: string;
      /**
       * A globe when zoomed out, instead of a flat map. Not together with terrain, which keeps it flat.
       */
      globe?: boolean;
      /**
       * Seen when the map is tilted, and around the globe.
       */
      sky?: {
        color?: string;
        horizon?: string;
        /**
         * How much the distance fades into the horizon, in percent.
         */
        haze?: number;
      };
      /**
       * On buildings and other raised shapes.
       */
      light?: {
        /**
         * Where it comes from, in degrees from north, clockwise.
         */
        direction?: number;
        /**
         * Degrees above the horizon.
         */
        height?: number;
        strength?: number;
        color?: string;
      };
      terrain?: {
        /**
         * The id of an elevation layer on the map: a data raster in metres. Without it, or for someone who may not read it, the ground is flat. `closed` in an answer stands for a layer that the caller can't see; sent back, the terrain stays as it is.
         */
        layer: string;
        exaggeration?: number;
      };
    };
    views?: {
      /**
       * Unique within the design; own CSS can name it as `data-id`.
       */
      id: string;
      name: string;
      /**
       * @minItems 2
       * @maxItems 2
       */
      center: [number, number];
      zoom: number;
      bearing?: number;
      pitch?: number;
      /**
       * The ids of the layers it shows, and it hides the others; absent: it changes none.
       */
      layers?: string[];
    }[];
    /**
     * The map opens with a flight, though not for those who ask for less motion.
     */
    flight?: boolean;
    limits?: {
      minZoom?: number;
      maxZoom?: number;
      /**
       * West, south, east, north: visitors can't leave it.
       *
       * @minItems 4
       * @maxItems 4
       */
      area?: [number, number, number, number];
    };
  } | null;
}
/**
 * The map's initial view. Null means the view fits the layers.
 */
export interface MapView {
  /**
   * [longitude, latitude]
   *
   * @minItems 2
   * @maxItems 2
   */
  center: [number, number];
  zoom: number;
  bearing: number;
  pitch: number;
}
/**
 * One layer of a map, with its style, visibility and opacity.
 */
export interface MapLayer {
  layerId: string;
  /**
   * Null: the layer's default style.
   */
  styleId: string | null;
  visible: boolean;
  opacity: number;
  /**
   * One of the map's `groups` (D-174).
   */
  groupId: string | null;
  /**
   * The rows the map shows of it (D-175), for display only; null for all, and for a layer hidden from the map's owner.
   */
  filter: {
    [k: string]: unknown;
  } | null;
  /**
   * What a click on its features and the pointer over them do (D-206); null: a popup with the fields.
   */
  interaction: {
    /**
     * A popup, by default, a panel at the side of the map, or nothing.
     */
    click?: "popup" | "side" | "none";
    /**
     * Markdown with the feature's values, such as `**{name}**`, instead of the list of its fields.
     */
    text?: string;
    /**
     * A label, the feature highlighted, both, or nothing, by default.
     */
    hover?: "none" | "label" | "highlight" | "both";
    /**
     * The label's text with the feature's values; absent: as the popup's title.
     */
    label?: string;
  } | null;
  /**
   * A style of this map alone (D-205), drawn instead of `styleId`; null for none, and for a layer hidden from the map's owner.
   */
  style: {
    layers: {
      id: string;
      type: string;
      [k: string]: unknown;
    }[];
    metadata?: {
      [k: string]: unknown;
    };
  } | null;
  /**
   * Under the basemap's names or buildings (D-205); null: above all of it.
   */
  below: ("names" | "buildings") | null;
  /**
   * Why the filter no longer works, for people: an attribute is gone or changed its type. The map then shows nothing of the layer.
   */
  filterProblem: string | null;
  /**
   * The map is public but doesn't open this layer, which isn't public (D-170): only those who may read the layer themselves see it on the map.
   */
  closed: boolean;
  layer: {
    id: string;
    slug: string | null;
    /**
     * Null, with `slug`, `geometryType`, `kind` and `styleName`, for the map's owner when they can't read the layer any more. For anyone else such a layer is left out of the map.
     */
    title: string | null;
    geometryType: string | null;
    kind: ("vector" | "raster") | null;
    /**
     * A private layer is readable through a public map that an admin, or a publisher who may make the layer public, made public or saved (D-170).
     */
    visibility: "public" | "private";
  };
  /**
   * The chosen style's name, or the default style's.
   */
  styleName: string | null;
}
/**
 * A group of a map's layers (D-174). They stand next to each other in the map's order.
 */
export interface MapGroup {
  id: string;
  title: string;
  /**
   * The viewer starts with the group folded.
   */
  folded: boolean;
}
/**
 * What a map was after a save (D-217).
 */
export interface MapVersion {
  /**
   * Also opens its preview, as a draft's id does.
   */
  id: string;
  name: string | null;
  createdAt: string;
  /**
   * Who saved it; null for a change outside the editor, such as a renamed field or a deleted layer, or once that person is deleted.
   */
  by: Person | null;
  /**
   * The newest version, while the map is still as it says.
   */
  current: boolean;
}
/**
 * The signed-in user, their role and their teams.
 */
export interface Me {
  id: string;
  email: string;
  name: string;
  /**
   * What the user may do (D-165). viewer: read and export what their teams allow; editor: also edit features; publisher: also upload and manage layers; admin: everything, everywhere.
   */
  role: "admin" | "publisher" | "editor" | "viewer";
  /**
   * What the role lets the user do. administer: everything; edit_features: edit features where a team has `write`; manage_layers: upload and manage layers where a team may.
   */
  abilities: ("administer" | "edit_features" | "manage_layers")[];
  /**
   * The catalogue lists everything public, whatever `listed` says of a map or layer (D-208).
   */
  listsAll: boolean;
  /**
   * The user's teams, by name: which layers and maps they work with.
   */
  teams: {
    id: string;
    name: string;
  }[];
  /**
   * The password they were given is temporary (D-259). Until they choose their own, every other route answers 403 `password_change_required`, to their API keys too. They choose it in the panel, or with `POST /api/auth/change-password` and the body `{currentPassword, newPassword}`; the same password again answers 400 `{code: "PASSWORD_UNCHANGED"}`.
   */
  mustChangePassword: boolean;
  /**
   * The API key the request was made with (D-172); null for a session.
   */
  key: {
    name: string;
    prefix: string;
    access: "read" | "write";
    expiresAt: string | null;
  } | null;
}
/**
 * The data that is a person's alone (D-197): what `DELETE /api/users/{id}?data=true` deletes, and what of their personal team's stays.
 */
export interface PersonData {
  /**
   * A deletion has begun and is not finished; this is what is left.
   */
  started: boolean;
  /**
   * Their personal team (D-195) and how many other people are in it. It stays when the user is deleted without the data.
   */
  team: {
    id: string;
    name: string;
    otherMembers: number;
  } | null;
  /**
   * Layers that their personal team manages and no other team does. The table of a registered layer (`postgis_table`) stays.
   */
  layers: {
    id: string;
    slug: string;
    title: string;
    visibility: "public" | "private";
    sourceType: "postgis_table" | "upload" | "remote";
    /**
     * Other teams that read it.
     */
    readers: string[];
  }[];
  /**
   * Maps they own. Their public addresses stop working.
   */
  maps: {
    id: string;
    slug: string;
    title: string;
    visibility: "public" | "private";
    /**
     * Map keys that work now and stop working.
     */
    keys: number;
    /**
     * Other teams it is shared with.
     */
    teams: string[];
  }[];
  /**
   * Uploaded files of their personal team that nothing else uses.
   */
  files: {
    id: string;
    filename: string;
    size: number;
    /**
     * Still being sent.
     */
    pending: boolean;
  }[];
  fileBytes: number;
  /**
   * Photos and PDFs on the features of these layers.
   */
  attachments: {
    count: number;
    bytes: number;
  };
  /**
   * Jobs that are making new layers for the team; they are cancelled.
   */
  loading: number;
  /**
   * Their exports that can still be downloaded.
   */
  exports: number;
  /**
   * Their personal API keys.
   */
  keys: number;
  /**
   * Layers of the personal team, or made from its files, that stay with their files. `managed`: the other teams in `teams` manage it; `unmanaged`: no team does.
   */
  stays: {
    id: string;
    slug: string;
    title: string;
    reason: "managed" | "unmanaged";
    teams: string[];
  }[];
  /**
   * Maps of other people, or of nobody, and the layers they would lose.
   */
  otherMaps: {
    id: string;
    slug: string;
    title: string;
    owner: Person | null;
    layers: {
      id: string;
      title: string;
    }[];
  }[];
  /**
   * Send it with the deletion.
   */
  fingerprint: string;
}
/**
 * The caller's sample data (D-219): an upload, its layers and a finished map.
 */
export interface Sample {
  /**
   * `loading` until the map is made; `failed`: it can be loaded again; `removing`: a removal has begun, and something is left.
   */
  state: "loading" | "failed" | "ready" | "removing";
  /**
   * Why it could not be loaded.
   */
  error: string | null;
  /**
   * Of the load.
   */
  progress: number;
  /**
   * Null: not made yet, or deleted.
   */
  map: {
    id: string;
    title: string;
  } | null;
  layers: {
    id: string;
    title: string;
  }[];
  /**
   * A removal left only layers that other maps use: there is nothing more to remove now.
   */
  kept: boolean;
}
/**
 * What removing the sample data would do now.
 */
export interface SampleRemoval {
  map: {
    id: string;
    title: string;
    public: boolean;
    /**
     * With a team, or by a key.
     */
    shared: boolean;
  } | null;
  layers: {
    id: string;
    title: string;
    public: boolean;
    /**
     * Another map uses it. The file stays with it.
     */
    stays: boolean;
    /**
     * The caller's other maps that use it.
     */
    usedBy: {
      id: string;
      title: string;
    }[];
    /**
     * How many maps of other people do.
     */
    usedByOthers: number;
  }[];
  /**
   * The map was saved, or a layer's styles, rows or attachments changed, since it was made.
   */
  changed: boolean;
  /**
   * The map has changes that nobody saved.
   */
  unsaved: boolean;
  /**
   * Why nothing can be removed now, as `DELETE` would answer.
   */
  refused: {
    code: string;
    message: string;
  } | null;
}
/**
 * An upload, with what the caller can do with its file (D-198).
 */
export interface ShownUpload {
  id: string;
  /**
   * The name as given.
   */
  filename: string;
  /**
   * Bytes, as declared.
   */
  size: number;
  contentType: string;
  /**
   * pending: being sent; uploaded: in storage, its job queued; processing, done, failed: the job's progress; aborted: given up.
   */
  status: "pending" | "uploaded" | "processing" | "done" | "failed" | "aborted";
  error: string | null;
  createdAt: string;
  updatedAt: string;
  /**
   * Null once the person is deleted. Admins see every name, others only their own.
   */
  uploadedBy: Person | null;
  /**
   * The team that gets the layers made from it (D-169). Null: they are for admins only.
   */
  team: {
    id: string;
    name: string;
  } | null;
  /**
   * The caller may download the file (`GET /uploads/{id}/download`): an admin, or a publisher in its team who manages every layer made from it. False while it is being sent and once it was aborted.
   */
  canDownload: boolean;
  /**
   * What keeps it from being deleted: a layer made from it, or a job that reads it and is queued or running.
   */
  inUse: ("layer" | "job") | null;
  /**
   * It counts for the caller's own storage (`GET /api/me/storage`).
   */
  mine: boolean;
  /**
   * The first two layers that use it, of those the caller reads. `GET /api/uploads/{id}` lists them all.
   */
  layers: LayerRef[];
  /**
   * How many layers use it, whether or not the caller reads them.
   */
  layerCount: number;
  /**
   * Set when the file is an earlier file of a layer whose data was replaced since (D-258). The present file and the one before are kept; older ones are deleted after `KARTA_BUILD_GRACE_PERIOD`. Such a file is not counted as one that no layer uses, and it can be deleted by hand.
   */
  earlierOf: {
    /**
     * The layer. Null: one the caller doesn't read.
     */
    layer: LayerRef | null;
    /**
     * When the clean-up deletes the file at the earliest. Null: it is the file before the present one, which is kept while the layer is there.
     */
    deletedAfter: string | null;
  } | null;
}
/**
 * An icon of a sprite set. Its name is the image name in styles, after the set's prefix.
 */
export interface SpriteIcon {
  id: string;
  name: string;
  createdAt: string;
}
/**
 * A set of SVG icons, built into one sprite sheet. Styles name its icons as `karta-<slug>:<icon>`.
 */
export interface SpriteSet {
  id: string;
  name: string;
  /**
   * Fixed at creation: styles refer to it.
   */
  slug: string;
  /**
   * Bumped by each build.
   */
  revision: number;
  /**
   * Build the icons recolourable, as signed distance fields: one shape each, coloured by `icon-color`. False keeps the SVGs' own colours.
   */
  sdf: boolean;
  built: boolean;
  /**
   * The /pub URL of the current build, without extension; null until built.
   */
  spriteUrl: string | null;
  icons: SpriteIcon[];
  /**
   * The set's latest build job.
   */
  job: Job | null;
}
export interface Stats {
  /**
   * Layers the caller can read.
   */
  layers: number;
  /**
   * Maps the caller can open.
   */
  maps: number;
  /**
   * Styles of the layers the caller can read.
   */
  styles: number;
  /**
   * All users; null for non-admins.
   */
  users: number | null;
  /**
   * Null for non-admins.
   */
  jobs: {
    running: number;
    /**
     * Jobs that failed in the last 24 hours.
     */
    failed24h: number;
  } | null;
  /**
   * Which of a newcomer's steps the caller has done themselves; null for who can't add layers.
   */
  firstSteps: {
    /**
     * Loaded a file, or added a layer another way.
     */
    data: boolean;
    /**
     * Made or changed a style. The one a layer starts with doesn't count.
     */
    style: boolean;
    /**
     * Made a map.
     */
    map: boolean;
    /**
     * Made a map public that still is, shared one with a team, or gave one a key.
     */
    share: boolean;
  } | null;
}
/**
 * Whether the features of a registered table can be changed, and what the table allows (D-192).
 */
export interface TableEditing {
  /**
   * `paused`: unlocked, but `problems` says why nothing can be changed now.
   */
  state: "locked" | "unlocked" | "paused";
  /**
   * What rules the table out; empty when it can be unlocked.
   */
  problems: {
    code:
      | "table_missing"
      | "not_a_table"
      | "inherited"
      | "has_rules"
      | "row_security"
      | "columns_changed"
      | "no_feature_id"
      | "no_grant"
      | "nothing_to_change";
    message: string;
  }[];
  /**
   * The table was dropped and made again since it was unlocked, so it is locked again.
   */
  tableReplaced: boolean;
  fields: {
    name: string;
    type: string;
    editable: boolean;
    /**
     * Why it stays as it is: not in the table any more, the feature id, part of the primary key, filled by PostgreSQL, referred to by another table, or not granted.
     */
    reason:
      | (
          | "missing"
          | "feature_id"
          | "primary_key"
          | "generated"
          | "identity"
          | "referenced"
          | "no_grant"
        )
      | null;
  }[];
  shape: {
    editable: boolean;
    /**
     * As for a field, or what the map editor can't keep: mixed or curved shapes, heights, measures, or a column without a coordinate system.
     */
    reason:
      | (
          | "missing"
          | "feature_id"
          | "primary_key"
          | "generated"
          | "identity"
          | "referenced"
          | "no_grant"
          | "mixed_shapes"
          | "has_z"
          | "has_m"
          | "no_srid"
        )
      | null;
  };
  /**
   * The triggers that run when a feature is changed.
   */
  triggers: {
    name: string;
    table: string;
    function: string;
    definition: string;
    /**
     * It came, or changed, after the unlock.
     */
    isNew: boolean;
  }[];
  /**
   * Karta's database login owns the table, so only this lock protects it.
   */
  sharedLogin: boolean;
  /**
   * What the database owner runs to allow changes, in SQL.
   */
  grants: {
    table: string;
    columns: string;
  };
  /**
   * Teams that can edit once it is unlocked; `rows`: within a row rule.
   */
  teams: {
    id: string;
    name: string;
    rows: boolean;
  }[];
  unlockedAt: string | null;
  unlockedBy: Person | null;
  /**
   * Of these findings, for the unlock.
   */
  fingerprint: string;
}
/**
 * A team: a group of people that layer permissions, row rules and map shares are given to.
 */
export interface Team {
  id: string;
  name: string;
  description: string | null;
  /**
   * People in the team, disabled ones too.
   */
  memberCount: number;
  /**
   * Layers the team may read.
   */
  layerCount: number;
  /**
   * Maps shared with the team.
   */
  mapCount: number;
  /**
   * Its publishers may make public the layers it manages (D-170).
   */
  canMakePublic: boolean;
  /**
   * Made as one person's own team when they first signed in (D-195). Stays true when they are deleted.
   */
  personal: boolean;
  /**
   * Whose own team it is: made together with the account at their first sign-in (D-195). Null for any other team.
   */
  personalUserId: string | null;
  createdAt: string;
}
/**
 * A team with its members and the maps shared with it.
 */
export interface TeamDetail {
  id: string;
  name: string;
  description: string | null;
  /**
   * People in the team, disabled ones too.
   */
  memberCount: number;
  /**
   * Layers the team may read.
   */
  layerCount: number;
  /**
   * Maps shared with the team.
   */
  mapCount: number;
  /**
   * Its publishers may make public the layers it manages (D-170).
   */
  canMakePublic: boolean;
  /**
   * Made as one person's own team when they first signed in (D-195). Stays true when they are deleted.
   */
  personal: boolean;
  /**
   * Whose own team it is: made together with the account at their first sign-in (D-195). Null for any other team.
   */
  personalUserId: string | null;
  createdAt: string;
  /**
   * By name.
   */
  members: TeamMember[];
  /**
   * By title.
   */
  maps: {
    id: string;
    slug: string;
    title: string;
    /**
     * An admin shared it: the team reads whole the layers it had no permission on then, or when an admin added them.
     */
    grants: boolean;
  }[];
}
/**
 * Someone in a team. Their role says what they may do, the team with which layers and maps.
 */
export interface TeamMember {
  id: string;
  name: string;
  email: string;
  role: "admin" | "publisher" | "editor" | "viewer";
  status: "active" | "disabled";
}
/**
 * A file uploaded to storage, to be loaded as layers (D-059, D-060).
 */
export interface Upload {
  id: string;
  /**
   * The name as given.
   */
  filename: string;
  /**
   * Bytes, as declared.
   */
  size: number;
  contentType: string;
  /**
   * pending: being sent; uploaded: in storage, its job queued; processing, done, failed: the job's progress; aborted: given up.
   */
  status: "pending" | "uploaded" | "processing" | "done" | "failed" | "aborted";
  error: string | null;
  createdAt: string;
  updatedAt: string;
  /**
   * Null once the person is deleted. Admins see every name, others only their own.
   */
  uploadedBy: Person | null;
  /**
   * The team that gets the layers made from it (D-169). Null: they are for admins only.
   */
  team: {
    id: string;
    name: string;
  } | null;
}
/**
 * A user, with their role and teams. Passwords are never returned.
 */
export interface User {
  id: string;
  name: string;
  email: string;
  /**
   * What the user may do (D-165). viewer: read and export what their teams allow; editor: also edit features; publisher: also upload and manage layers; admin: everything, everywhere.
   */
  role: "admin" | "publisher" | "editor" | "viewer";
  /**
   * The user's teams, by name: which layers and maps they work with.
   */
  teams: {
    id: string;
    name: string;
  }[];
  /**
   * The team made together with their account at their first sign-in (D-195).
   */
  personalTeam: {
    id: string;
    name: string;
  } | null;
  /**
   * A disabled user cannot sign in, and their sessions have ended.
   */
  status: "active" | "disabled";
  /**
   * The user has set a password.
   */
  hasPassword: boolean;
  /**
   * How the user can sign in or has signed in: `password`, and `oidc`, `github` or `oauth2` for the sign-in provider (D-194). Empty until they first do.
   */
  signsInWith: string[];
  /**
   * A deletion with their data has begun and is not finished (D-197). The account is disabled. Delete the user with `data=true` again to go on.
   */
  deletionStarted: boolean;
  /**
   * There is an invite link that is unused and not expired.
   */
  invitePending: boolean;
  /**
   * Bytes that count for the user's storage limit (D-196): the files they uploaded and the photos and PDFs they added. Also counted for an admin, who has no limit.
   */
  storageUsed: number;
  createdAt: string;
}
/**
 * An address that is told what changed (D-177). The secret is never in it.
 */
export interface Webhook {
  id: string;
  name: string;
  url: string;
  events: (
    | "layer.created"
    | "layer.updated"
    | "layer.data_changed"
    | "layer.deleted"
    | "map.created"
    | "map.updated"
    | "map.deleted"
    | "job.failed"
  )[];
  /**
   * The chosen layers, which may be gone since; null: every layer.
   */
  layerIds: string[] | null;
  enabled: boolean;
  /**
   * Karta turned it off itself: it failed for 5 days, or its receiver answered 410.
   */
  stopped: boolean;
  stoppedAt: string | null;
  /**
   * Since when nothing has been delivered; null after a delivery that worked.
   */
  failingSince: string | null;
  lastDelivery: {
    status: "pending" | "delivered" | "failed";
    at: string;
  } | null;
  createdAt: string;
  /**
   * Who set it up; null when that person was deleted since.
   */
  createdBy: Person | null;
  /**
   * Whether that person is an active admin now. When false, they lost the role, were disabled or were deleted, and the webhook goes on all the same (D-224).
   */
  createdByActiveAdmin: boolean;
}
/**
 * One message to one webhook. Kept for 30 days.
 */
export interface WebhookDelivery {
  /**
   * Also the message's `webhook-id`, the same at every attempt.
   */
  id: string;
  event:
    | "layer.created"
    | "layer.updated"
    | "layer.data_changed"
    | "layer.deleted"
    | "map.created"
    | "map.updated"
    | "map.deleted"
    | "job.failed"
    | "test";
  /**
   * The layer, map or job; null for a test.
   */
  subjectId: string | null;
  /**
   * The layer's or map's title then; for a job its layer's title, or its type.
   */
  title: string | null;
  status: "pending" | "delivered" | "failed";
  attempts: number;
  /**
   * Of the last attempt.
   */
  responseStatus: number | null;
  /**
   * Why the last attempt failed.
   */
  error: string | null;
  createdAt: string;
  lastAttemptAt: string | null;
  /**
   * Null once delivered or failed.
   */
  nextAttemptAt: string | null;
}
