import { Hono } from "hono";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import { apiErrorResponse, errorJson } from "../errors.js";
import { madeByRecipe } from "../openapi/recipe-error.js";
import { named, Person, Timestamp, Uuid } from "../openapi/schemas.js";
import type { ErrorDoc, RouteDoc } from "../openapi/types.js";
import {
  MAX_PARTS_PER_CALL,
  UPLOAD_SORTS,
  UPLOAD_STATUSES,
  UPLOAD_URL_LIFETIME,
  UPLOAD_URLS_EXPIRED_MS,
  type UploadService,
} from "../uploads/service.js";
import { type NamePeople, nameOwn } from "../users/names.js";
import { JobSchema, SourceSrid, tooManyLoads } from "./jobs.js";
import { LayerRefSchema } from "./layers.js";
import { anyOf, Limit, Offset, parseListQuery, Search, sortParam, Total } from "./list-query.js";

const ListQuery = z.strictObject({
  status: anyOf(UPLOAD_STATUSES, "uploads with this status").optional(),
  q: Search("the filename").optional(),
  unused: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional()
    .meta({
      description:
        "`true`: only stored files that no layer uses and no job reads (D-258), which can be deleted. Files that a schedule fetched and the sample data are never among them. `false`: the others.",
    }),
  sort: sortParam(UPLOAD_SORTS, "-created").optional(),
  limit: Limit.optional(),
  offset: Offset.optional(),
});

const CreateBody = z.strictObject({
  filename: z.string().trim().min(1).max(255),
  size: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  contentType: z.string().max(255),
  // D-169: whose the layers will be.
  teamId: Uuid.nullable().optional().meta({
    description:
      "The team that gets the new layers (D-169): in full read, export and manage, and write for vector data. Required unless the caller is an admin, and then one of the caller's own; an admin may name any team, or none for layers only admins reach. To replace a layer's data, a team that manages the layer.",
  }),
  replaceLayerId: Uuid.optional().meta({
    description:
      "The layer whose data this file is to replace (D-116). Only a check, so that a large file isn't sent for nothing: the request is refused for what `POST /api/uploads/{id}/complete` would refuse now, and nothing of it is kept. Send it there again; it is checked again.",
  }),
  dropAttachments: z.boolean().optional().meta({
    description:
      "With `replaceLayerId`, vector only: don't refuse because the photos and PDFs on the layer's features would be lost (D-186). Only `dropAttachments` at `/complete` removes them.",
  }),
});

const PartsBody = z.strictObject({
  partNumbers: z.array(z.number().int().min(1).max(10_000)).min(1).max(MAX_PARTS_PER_CALL),
});

/** Every part of a multipart upload, as storage answered it. */
export const SentParts = z
  .array(
    z.strictObject({
      partNumber: z.number().int().min(1).max(10_000),
      etag: z.string().min(1).max(200),
    }),
  )
  .max(10_000);

const CompleteBody = z.strictObject({
  parts: SentParts.optional(),
  // D-106: a zip is vector unless the panel says raster; raster extensions are raster.
  kind: z.enum(["vector", "raster"]).optional(),
  // Re-ingest (D-116, D-117): the upload replaces this layer's data.
  replaceLayerId: Uuid.optional().meta({
    description:
      "Replace this layer's data with the file (D-116). The layer must be an uploaded layer of the file's kind, with no replace or build of it queued or running. Its id, styles, permissions and maps stay.",
  }),
  sourceTable: z.string().min(1).max(1000).optional().meta({
    description:
      "With `replaceLayerId`, vector only: the table of the file to load, by its name in the file, when the file holds several (D-117).",
  }),
  allowDroppedColumns: z.boolean().optional().meta({
    description:
      "With `replaceLayerId`, vector only: go ahead when row rules, the feature-id column or the time attribute use columns the new data lacks. Those permissions are deleted, so the teams concerned lose access, and the settings reset to none (D-117).",
  }),
  dropAttachments: z.boolean().optional().meta({
    description:
      "With `replaceLayerId`, vector only: go ahead although the photos and PDFs on the layer's features are lost, as the new data has other features (D-186).",
  }),
  sourceSrid: SourceSrid.optional().meta({
    description:
      "Vector only, and not KML or KMZ: the SRID of the coordinate system to read the file's coordinates in, one PostGIS knows (D-119, D-281). It converts nothing, and goes before what the file says. Without it, the file's own system counts; a CSV's coordinates are longitude and latitude (EPSG:4326). Also with `replaceLayerId`.",
  }),
});

const invalidBody = (error: z.ZodError) => errorJson("invalid_body", z.prettifyError(error));

/**
 * Browser uploads straight to storage (D-060), under /api. Reads need a
 * signed-in user; changes need an admin (the /api guards).
 */
export function uploadRoutes(uploads: UploadService, people: NamePeople = nameOwn): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);

  routes.get("/uploads/settings", (c) => c.json(uploads.settings()));

  routes.get("/uploads", async (c) => {
    const parsed = parseListQuery(c, ListQuery);
    if ("response" in parsed) return parsed.response;
    const page = await uploads.list(parsed.data, c.var.user);
    await people(
      c.var.user,
      page.uploads.map((u) => u.uploadedBy),
    );
    return c.json(page);
  });

  routes.post("/uploads", async (c) => {
    const body = CreateBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    const { replaceLayerId, dropAttachments, ...file } = body.data;
    if (!replaceLayerId && dropAttachments) {
      return c.json(
        errorJson("invalid_body", "`dropAttachments` goes with `replaceLayerId` only."),
        400,
      );
    }
    const created = await uploads.create(
      {
        ...file,
        replace: replaceLayerId ? { layerId: replaceLayerId, dropAttachments } : undefined,
      },
      c.var.user,
    );
    await people(c.var.user, [created.upload.uploadedBy]);
    return c.json(created, 201);
  });

  routes.get("/uploads/:id", async (c) => {
    const found = await uploads.get(c.req.param("id"), c.var.user);
    await people(c.var.user, [found.upload.uploadedBy, ...found.jobs.map((j) => j.createdBy)]);
    return c.json(found);
  });

  routes.post("/uploads/:id/parts", async (c) => {
    const body = PartsBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    return c.json({
      parts: await uploads.signParts(c.req.param("id"), body.data.partNumbers, c.var.user),
    });
  });

  routes.post("/uploads/:id/complete", async (c) => {
    // An empty body is fine for a single PUT.
    const raw = await c.req.text();
    let json: unknown;
    try {
      json = raw.trim() === "" ? {} : JSON.parse(raw);
    } catch {
      json = undefined;
    }
    const body = CompleteBody.safeParse(json);
    if (!body.success) return c.json(invalidBody(body.error), 400);
    const { parts, kind, replaceLayerId, sourceSrid } = body.data;
    const { sourceTable, allowDroppedColumns, dropAttachments } = body.data;
    if (!replaceLayerId && (sourceTable !== undefined || allowDroppedColumns || dropAttachments)) {
      return c.json(
        errorJson(
          "invalid_body",
          "`sourceTable`, `allowDroppedColumns` and `dropAttachments` go with `replaceLayerId` only.",
        ),
        400,
      );
    }
    const replace = replaceLayerId
      ? { layerId: replaceLayerId, sourceTable, allowDroppedColumns, dropAttachments }
      : undefined;
    const { id } = c.req.param();
    const done = await uploads.complete(id, parts, c.var.user, kind, replace, sourceSrid);
    await people(c.var.user, [done.upload.uploadedBy, done.job.createdBy]);
    return c.json(done);
  });

  routes.post("/uploads/:id/abort", async (c) => {
    const upload = await uploads.abort(c.req.param("id"), c.var.user);
    await people(c.var.user, [upload.uploadedBy]);
    return c.json({ upload });
  });

  routes.delete("/uploads/:id", async (c) => {
    await uploads.delete(c.req.param("id"), c.var.user);
    return c.body(null, 204);
  });

  return routes;
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

/** An upload as the API returns it (`UploadJson`): no storage key, no multipart id. */
export const UploadSchema = named(
  "Upload",
  "A file uploaded to storage, to be loaded as layers (D-059, D-060).",
  z.strictObject({
    id: Uuid,
    filename: z.string().meta({ description: "The name as given." }),
    size: z.number().int().meta({ description: "Bytes, as declared." }),
    contentType: z.string(),
    status: z.enum(["pending", "uploaded", "processing", "done", "failed", "aborted"]).meta({
      description:
        "pending: being sent; uploaded: in storage, its job queued; processing, done, failed: the job's progress; aborted: given up.",
    }),
    error: z.string().nullable(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
    uploadedBy: Person.nullable().meta({
      description: "Null once the person is deleted. Admins see every name, others only their own.",
    }),
    team: z.strictObject({ id: Uuid, name: z.string() }).nullable().meta({
      description:
        "The team that gets the layers made from it (D-169). Null: they are for admins only.",
    }),
  }),
);

/** An upload where uploads are shown (`ShownUpload`). */
const ShownUploadSchema = named(
  "ShownUpload",
  "An upload, with what the caller can do with its file (D-198).",
  UploadSchema.extend({
    canDownload: z.boolean().meta({
      description:
        "The caller may download the file (`GET /uploads/{id}/download`): an admin, or a publisher in its team who manages every layer made from it. False while it is being sent and once it was aborted.",
    }),
    inUse: z.enum(["layer", "job"]).nullable().meta({
      description:
        "What keeps it from being deleted: a layer made from it, or a job that reads it and is queued or running.",
    }),
    mine: z.boolean().meta({
      description: "It counts for the caller's own storage (`GET /api/me/storage`).",
    }),
    layers: z.array(LayerRefSchema).meta({
      description:
        "The first two layers that use it, of those the caller reads. `GET /api/uploads/{id}` lists them all.",
    }),
    layerCount: z.number().int().meta({
      description: "How many layers use it, whether or not the caller reads them.",
    }),
    earlierOf: z
      .strictObject({
        layer: LayerRefSchema.nullable().meta({
          description: "The layer. Null: one the caller doesn't read.",
        }),
        deletedAfter: Timestamp.nullable().meta({
          description:
            "When the clean-up deletes the file at the earliest. Null: it is the file before the present one, which is kept while the layer is there.",
        }),
      })
      .nullable()
      .meta({
        description:
          "Set when the file is an earlier file of a layer whose data was replaced since (D-258). The present file and the one before are kept; older ones are deleted after `KARTA_BUILD_GRACE_PERIOD`. Such a file is not counted as one that no layer uses, and it can be deleted by hand.",
      }),
  }),
);

/** How to send a file: the answers that start an upload, of data or of a zip of photos. */
export const STARTED_UPLOADS = [
  z.strictObject({
    upload: UploadSchema,
    method: z.literal("single"),
    url: z.string().meta({ description: "A pre-signed PUT URL." }),
    headers: z.strictObject({ "Content-Type": z.string() }),
  }),
  z.strictObject({
    upload: UploadSchema,
    method: z.literal("multipart"),
    partSize: z.number().int().meta({ description: "Bytes per part; the last is smaller." }),
    partCount: z.number().int(),
  }),
] as const;

const uploadNotFound = { status: 404, code: "upload_not_found", when: "No such upload." } as const;
const notPending = {
  status: 409,
  code: "upload_not_pending",
  when: "The upload is no longer pending.",
} as const;
const notYours = [
  { status: 403, code: "not_your_upload", when: "Someone else of the team started the upload." },
  { status: 403, code: "not_in_team", when: "The caller is no longer in the upload's team." },
] as const;
/** For every route that adds or completes a file (D-196). */
export const storageLimitDoc = (when: string): ErrorDoc => ({
  status: 409,
  code: "storage_limit",
  when: `${when} \`limit\` says how much a person may store, in bytes, and \`used\` how much you do; \`used\` is left out when the file counts for someone else. Also when files deleted a moment ago, whose upload addresses still work, would make it more than three times the limit, or when you have 20,000 such addresses (then without \`limit\`, for admins too): try again in about an hour and a half.`,
});
/** Beside it on the same routes: the limit of the whole installation (D-263). */
export const installationLimitDoc: ErrorDoc = {
  status: 409,
  code: "installation_storage_limit",
  when: "The file fits in no room that is left in the whole installation (`KARTA_STORAGE_MAX_BYTES`), for admins too. `limit` says how much the installation may store, in bytes, and `used` how much it does, without this file. Deleting files makes room. Also when files deleted a moment ago, whose upload addresses still work, would make it more than three times the limit: try again in about an hour and a half.",
};
export const STILL_OVER =
  "The person whose file it is stores more than they may, as the limit was lowered since. It can be completed once there is room.";
const UPLOAD_ID = { id: "The upload's id." };

/** What a replace is refused for (D-116): when the upload starts, and again when it is complete. */
const replaceManageRequired: ErrorDoc = {
  status: 403,
  code: "manage_required",
  when: "A non-admin replaces the data of a layer none of their teams manages, but they can read.",
};
const replaceKindMismatch: ErrorDoc = {
  status: 400,
  code: "kind_mismatch",
  when: "The file's kind (vector or raster) differs from the `replaceLayerId` layer's.",
};
const replaceLayerNotReplaceable: ErrorDoc = {
  status: 409,
  code: "layer_not_replaceable",
  when: "The `replaceLayerId` layer is not made from an upload: a registered table has Refresh instead.",
};
const replaceReplaceActive: ErrorDoc = {
  status: 409,
  code: "replace_active",
  when: "A replace or build of the `replaceLayerId` layer is queued or running.",
};
const replaceLayerBusy: ErrorDoc = {
  status: 409,
  code: "layer_busy",
  when: "A change of the `replaceLayerId` layer's fields is queued or running (D-178).",
};
const replaceAttachmentsLost: ErrorDoc = {
  status: 409,
  code: "attachments_lost",
  when: "The `replaceLayerId` layer's features have photos or PDFs, and `dropAttachments` is not true (D-186). `count` says how many.",
};
const replaceImportActive: ErrorDoc = {
  status: 409,
  code: "import_active",
  when: "Photos from a zip are being added to the `replaceLayerId` layer (D-190).",
};
const replaceLayerNotFound: ErrorDoc = {
  status: 422,
  code: "layer_not_found",
  when: "No layer with the `replaceLayerId` id, or one the caller can't read.",
};
const replaceRefusals = [
  replaceManageRequired,
  replaceKindMismatch,
  replaceLayerNotReplaceable,
  replaceReplaceActive,
  replaceLayerBusy,
  madeByRecipe,
  replaceAttachmentsLost,
  replaceImportActive,
  replaceLayerNotFound,
];

export const uploadDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/uploads/settings",
    operationId: "getUploadSettings",
    tag: "Uploads",
    summary: "Get upload limits",
    description:
      "The size limit, when a file is sent in parts and how large they are, and the accepted extensions.",
    auth: "publisher",
    stability: "stable",
    responses: {
      200: {
        description: "The settings.",
        schema: z.strictObject({
          maxBytes: z.number().int(),
          multipartThreshold: z.number().int().meta({
            description: "Files larger than this are sent in parts.",
          }),
          partSize: z.number().int().meta({
            description:
              "The usual part size; larger when a file would need more than 10,000 parts.",
          }),
          extensions: z.array(z.string()),
          vectorExtensions: z.array(z.string()).meta({
            description:
              "Vector data, CSV, KML and KMZ included (D-119). `.zip` is here, and is a raster only when completed as one.",
          }),
          rasterExtensions: z.array(z.string()),
        }),
      },
    },
  },
  {
    method: "get",
    path: "/uploads",
    operationId: "listUploads",
    tag: "Uploads",
    summary: "List uploads",
    description:
      "One page, newest first by default (D-143). Empty parameters count as absent. A publisher sees their teams' uploads.",
    auth: "publisher",
    stability: "stable",
    query: ListQuery,
    responses: {
      200: {
        description: "The page of uploads, and how many match.",
        schema: z.strictObject({
          uploads: z.array(ShownUploadSchema),
          total: Total,
          totalSize: z.number().int().meta({
            description:
              "Bytes of the files that match, before paging. An aborted upload has no file and adds nothing.",
          }),
          ownSize: z.number().int().meta({
            description: "Of `totalSize`: the bytes that count for the caller's own storage.",
          }),
        }),
      },
    },
  },
  {
    method: "post",
    path: "/uploads",
    operationId: "createUpload",
    tag: "Uploads",
    summary: "Start an upload",
    description: [
      "Records a pending upload and says how to send the file straight to storage (D-060). Then complete it with `POST /api/uploads/{id}/complete`.",
      "",
      "With `replaceLayerId`, the request is refused for what would stop the replace at `/complete`, before the file is sent. A .zip's kind is known only there. What changes in between is caught there.",
      "",
      `- \`single\`: PUT the whole file to \`url\` with the given headers.`,
      `- \`multipart\`: get part URLs from \`POST /api/uploads/{id}/parts\`, PUT each part, and keep each answer's ETag.`,
      "",
      `Upload URLs last ${UPLOAD_URL_LIFETIME / 60} minutes.`,
    ].join("\n"),
    auth: "publisher",
    stability: "stable",
    body: CreateBody,
    bodyExamples: {
      "A GeoPackage": {
        filename: "parcels.gpkg",
        size: 48_213_504,
        contentType: "application/geopackage+sqlite3",
      },
      "A file to replace a layer's data, checked before it is sent": {
        filename: "parcels-2027.gpkg",
        size: 2_147_483_648,
        contentType: "application/geopackage+sqlite3",
        replaceLayerId: "0b9c4f0e-7d1a-4c3e-9a51-2f6d8e4b7c10",
      },
    },
    responses: {
      201: {
        description: "The upload, and how to send it.",
        schema: z.union(STARTED_UPLOADS),
      },
    },
    errors: [
      { status: 403, code: "not_in_team", when: "A non-admin names a team they aren't in." },
      { status: 422, code: "team_required", when: "A non-admin names no team." },
      { status: 422, code: "team_not_found", when: "An admin names a team that doesn't exist." },
      { status: 400, code: "empty_file", when: "`size` is 0." },
      {
        status: 400,
        code: "invalid_body",
        when: "`dropAttachments: true` is given without `replaceLayerId`, or for a raster.",
      },
      ...replaceRefusals,
      storageLimitDoc("`size` is more than you may still store."),
      installationLimitDoc,
      tooManyLoads,
      { status: 413, code: "file_too_large", when: "`size` is above the limit." },
      {
        status: 415,
        code: "unsupported_format",
        when: "The extension is not accepted; `message` lists those that are.",
      },
    ],
  },
  {
    method: "get",
    path: "/uploads/:id",
    operationId: "getUpload",
    tag: "Uploads",
    summary: "Get an upload",
    description:
      "The upload, its jobs (newest first) and the layers made from it. A publisher opens their teams' uploads, with the jobs and layers of it they may see.",
    auth: "publisher",
    stability: "stable",
    params: UPLOAD_ID,
    responses: {
      200: {
        description: "The upload.",
        schema: z.strictObject({
          upload: ShownUploadSchema,
          jobs: z.array(JobSchema),
          layers: z.array(LayerRefSchema),
        }),
      },
    },
    errors: [uploadNotFound],
  },
  {
    method: "post",
    path: "/uploads/:id/parts",
    operationId: "signUploadParts",
    tag: "Uploads",
    summary: "Get URLs for parts",
    description: `Pre-signed PUT URLs for parts of a multipart upload, up to ${MAX_PARTS_PER_CALL} per call. Parts are numbered from 1. Also for a zip of photos (D-190), by whoever manages its layer.`,
    auth: "publisher",
    stability: "stable",
    params: UPLOAD_ID,
    body: PartsBody,
    responses: {
      200: {
        description: "A URL for each part number, once each.",
        schema: z.strictObject({
          parts: z.array(z.strictObject({ partNumber: z.number().int(), url: z.string() })),
        }),
      },
    },
    errors: [
      {
        status: 400,
        code: "invalid_part_number",
        when: "A part number is above the upload's part count.",
      },
      ...notYours,
      uploadNotFound,
      notPending,
      { status: 409, code: "upload_not_multipart", when: "The upload is a single PUT." },
    ],
  },
  {
    method: "post",
    path: "/uploads/:id/complete",
    operationId: "completeUpload",
    tag: "Uploads",
    summary: "Complete an upload",
    description: [
      "Checks the file in storage, marks the upload `uploaded` and queues its job: `vector_ingest`, or `raster_build` for a raster (by extension, or a zip with `kind: raster`, D-106). The worker makes the layers. The body may be empty for a single PUT; a multipart upload lists every part's ETag.",
      "",
      "With `replaceLayerId`, the job replaces that layer's data instead (re-ingest, D-116). The job has the layer's id; the layer keeps serving its current data until the job succeeds. A replace is checked before the file in storage is touched, and again when the job is recorded. A published vector layer is rebuilt afterwards (D-118).",
      "",
      "Only who started the upload completes it, or an admin. A publisher must still be in its team, and to replace must manage the layer (D-169). Their replace never removes a row rule: a file without the column of one fails the job.",
      "",
      'The coordinates are read in the system that the file names, and those of a CSV as longitude and latitude, unless `sourceSrid` names another (D-119, D-281). It is checked before the file in storage is touched. When the system is missing or can\'t be right, the job fails with `problem: "coordinate_system"` in its `result`: retry it with `sourceSrid`, without sending the file again.',
    ].join("\n"),
    bodyOptional: true,
    auth: "publisher",
    stability: "stable",
    params: UPLOAD_ID,
    body: CompleteBody,
    responses: {
      200: {
        description: "The upload and its job.",
        schema: z.strictObject({ upload: UploadSchema, job: JobSchema }),
      },
    },
    bodyExamples: {
      "A multipart upload": {
        parts: [
          { partNumber: 1, etag: '"9b2cf535f27731c974343645a3985328"' },
          { partNumber: 2, etag: '"6f1ed002ab5595859014ebf0951522d9"' },
        ],
      },
      "Replace a layer's data with one table of a file": {
        replaceLayerId: "0b9c4f0e-7d1a-4c3e-9a51-2f6d8e4b7c10",
        sourceTable: "parcels_2026",
      },
      "A CSV with coordinates in Web Mercator": { sourceSrid: 3857 },
    },
    errors: [
      {
        status: 400,
        code: "invalid_body",
        when: "`sourceTable`, `allowDroppedColumns: true` or `dropAttachments: true` is given without `replaceLayerId`, or for a raster; or `sourceSrid` is given for a raster, a KML or a KMZ.",
      },
      ...notYours,
      replaceManageRequired,
      storageLimitDoc(STILL_OVER),
      installationLimitDoc,
      tooManyLoads,
      { status: 400, code: "invalid_kind", when: "`kind` does not fit the file's extension." },
      replaceKindMismatch,
      uploadNotFound,
      notPending,
      replaceLayerNotReplaceable,
      replaceReplaceActive,
      replaceLayerBusy,
      madeByRecipe,
      replaceAttachmentsLost,
      replaceImportActive,
      {
        status: 409,
        code: "upload_for_photos",
        when: "The upload is a zip of photos (D-190), which has a route of its own.",
      },
      {
        status: 409,
        code: "upload_incomplete",
        when: "Parts are missing or unknown, storage refused them, or the stored size differs from the declared one. A failed multipart upload cannot be resumed.",
      },
      replaceLayerNotFound,
      {
        status: 422,
        code: "srid_not_found",
        when: "PostGIS does not know the `sourceSrid` coordinate system.",
      },
    ],
  },
  {
    method: "post",
    path: "/uploads/:id/abort",
    operationId: "abortUpload",
    tag: "Uploads",
    summary: "Abort an upload",
    description:
      "Gives up a pending upload and deletes what was sent. An upload still pending 24 hours after its last change is aborted by itself (D-155); asking for part URLs counts as a change. Aborting a zip of photos (D-190) also ends its import; whoever manages the layer can.",
    auth: "publisher",
    stability: "stable",
    params: UPLOAD_ID,
    responses: {
      200: { description: "The aborted upload.", schema: z.strictObject({ upload: UploadSchema }) },
    },
    errors: [uploadNotFound, notPending],
  },
  {
    method: "delete",
    path: "/uploads/:id",
    operationId: "deleteUpload",
    tag: "Uploads",
    summary: "Delete an upload",
    description:
      "Deletes the stored file and the upload's record (D-156). A pending upload must be aborted first, and an aborted one can be deleted once its upload URLs have expired. The jobs that read the file stay in the list, but can no longer be retried.",
    auth: "publisher",
    stability: "stable",
    params: UPLOAD_ID,
    responses: { 204: { description: "Deleted." } },
    errors: [
      uploadNotFound,
      {
        status: 409,
        code: "upload_pending",
        when: `The upload is pending, or was aborted less than ${UPLOAD_URLS_EXPIRED_MS / 60_000} minutes ago: the file may still arrive.`,
      },
      {
        status: 409,
        code: "upload_in_use",
        when: "A layer's current data came from the file, or a job that reads it is queued or running. The answer lists the `layers` (`id`, `slug`, `title`); the list is empty when only a job uses the file.",
      },
    ],
  },
];
