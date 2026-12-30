import { Hono } from "hono";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import { ParamError } from "../data/params.js";
import { ApiError, apiErrorResponse } from "../errors.js";
import {
  DOWNLOAD_BLOCKED,
  EXPORT_FORMATS,
  EXPORT_SORTS,
  type ExportService,
  MAX_UNFINISHED_EXPORTS,
} from "../exports/service.js";
import { INEXACT, inexactPath, parseSourceJson } from "../filters/json.js";
import { JOB_STATUSES } from "../jobs/service.js";
import { named, Person, Timestamp, Uuid } from "../openapi/schemas.js";
import type { RouteDoc } from "../openapi/types.js";
import { RowRuleJson } from "./layers.js";
import { anyOf, Limit, Offset, parseListQuery, Search, sortParam, Total } from "./list-query.js";

const finite = z.number().refine(Number.isFinite, "must be a finite number");

/** The filter part of `ExportRequest` (D-098, D-163). */
const FilterFields = {
  area: z
    .strictObject({ bbox: z.tuple([finite, finite, finite, finite]) })
    .nullable()
    .optional(),
  // Checked against the layer by the service: 400 invalid_filter.
  filter: RowRuleJson.nullable().optional(),
};

/** `ExportRequest` (contract: section 2). */
const ExportBody = z.strictObject({
  format: z.enum(EXPORT_FORMATS),
  crs: z.string().max(20).nullable().optional(),
  attributes: z.array(z.string().min(1).max(63)).max(1600).nullable().optional(),
  ...FilterFields,
});

/** The estimate takes the same body; only the filters count. */
const EstimateBody = ExportBody.partial({ format: true });

/** Only `exact=true` counts; any other value is false. */
const EstimateQuery = z.object({
  exact: z.string().optional().meta({
    description: "`true`: count the rows exactly as well, under the statement timeout.",
  }),
});

const ListQuery = z.strictObject({
  all: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional()
    .meta({ description: "`true`: everyone's exports (admins only; ignored for others)." }),
  status: anyOf(JOB_STATUSES, "exports whose job has this status").optional(),
  format: anyOf(EXPORT_FORMATS, "exports in this format").optional(),
  q: Search("the filename or the layer's title").optional(),
  sort: sortParam(EXPORT_SORTS, "-created").optional(),
  limit: Limit.optional(),
  offset: Offset.optional(),
});

/** The body; 400 invalid_filter for a number in the filter that a rule would round (D-163). */
async function parse<T>(schema: z.ZodType<T>, c: { req: { text(): Promise<string> } }) {
  const text = await c.req.text();
  let raw: unknown;
  try {
    raw = text.trim() === "" ? {} : JSON.parse(text);
  } catch {
    raw = undefined;
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new ApiError(400, "invalid_body", z.prettifyError(parsed.error));
  // Only the text shows it: parsed, the number is already another one.
  const source = raw && typeof raw === "object" && "filter" in raw ? exactSource(text) : undefined;
  const path = inexactPath(source);
  if (path !== undefined) {
    throw new ApiError(400, "invalid_filter", "The filters do not fit this layer.", {
      errors: [{ path, message: INEXACT }],
    });
  }
  return parsed.data;
}

function exactSource(text: string): unknown {
  try {
    return (parseSourceJson(text) as { filter?: unknown }).filter;
  } catch (e) {
    if (e instanceof ParamError) throw new ApiError(400, "invalid_filter", e.message);
    throw e;
  }
}

const withoutNulls = <T extends { area?: unknown }>(body: T) => ({
  ...body,
  area: body.area ?? undefined,
});

/**
 * Exports (D-097 to D-100), under /api, for any signed-in user: the service
 * checks that they may export the layer, and that an export is their own
 * (admins: any). The original file of an uploaded layer is for admins (D-101).
 */
export function exportRoutes(exports: ExportService): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);

  routes.post("/layers/:id/exports/estimate", async (c) => {
    const body = await parse(EstimateBody, c);
    const exact = EstimateQuery.parse(c.req.query()).exact === "true";
    return c.json(await exports.estimate(c.var.user, c.req.param("id"), withoutNulls(body), exact));
  });

  routes.post("/layers/:id/exports", async (c) => {
    const body = await parse(ExportBody, c);
    const created = await exports.create(c.var.user, c.req.param("id"), withoutNulls(body));
    return c.json({ export: created }, 202);
  });

  routes.get("/layers/:id/upload/download", async (c) => {
    const url = await exports.originalUploadUrl(c.var.user, c.req.param("id"));
    c.header("Cache-Control", "private, no-store");
    return c.redirect(url, 302);
  });

  // Beside the uploads' own routes, since it is the same download (D-198).
  routes.get("/uploads/:id/download", async (c) => {
    const url = await exports.uploadUrl(c.var.user, c.req.param("id"));
    c.header("Cache-Control", "private, no-store");
    return c.redirect(url, 302);
  });

  // A raster layer's COG (D-105): rights checked on each request, never stored.
  routes.get("/layers/:id/cog/download", async (c) => {
    const url = await exports.cogDownloadUrl(c.var.user, c.req.param("id"));
    c.header("Cache-Control", "private, no-store");
    return c.redirect(url, 302);
  });

  routes.get("/exports", async (c) => {
    const parsed = parseListQuery(c, ListQuery);
    if ("response" in parsed) return parsed.response;
    return c.json(await exports.list(c.var.user, parsed.data));
  });

  routes.get("/exports/:id", async (c) =>
    c.json({ export: await exports.get(c.var.user, c.req.param("id")) }),
  );

  routes.post("/exports/:id/cancel", async (c) =>
    c.json({ export: await exports.cancel(c.var.user, c.req.param("id")) }),
  );

  routes.delete("/exports/:id", async (c) => {
    await exports.remove(c.var.user, c.req.param("id"));
    return c.body(null, 204);
  });

  // Each download checks the rights again, so the redirect is never stored (D-100).
  routes.get("/exports/:id/download", async (c) => {
    const url = await exports.downloadUrl(c.var.user, c.req.param("id"));
    c.header("Cache-Control", "private, no-store");
    return c.redirect(url, 302);
  });

  return routes;
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

/** An export as the API returns it (`ExportJson`). */
export const ExportSchema = named(
  "Export",
  "A layer written to a file by a job (D-097 to D-100). It expires after a while; the file is then deleted.",
  z.strictObject({
    id: Uuid,
    layer: z
      .strictObject({ id: Uuid, slug: z.string(), title: z.string() })
      .nullable()
      .meta({ description: "Null once the layer is deleted, or closed to the caller (D-223)." }),
    format: z.enum(EXPORT_FORMATS),
    crs: z.string().meta({ description: "`EPSG:<code>`." }),
    filters: RowRuleJson.nullable().meta({ description: "The request's filters, as a rule." }),
    filtersText: z.string().nullable().meta({ description: "The filters in plain words." }),
    attributes: z.array(z.string()).nullable().meta({ description: "Null: all of them." }),
    filename: z.string().meta({
      description:
        "`<slug>-<date>.<ext>`; `export-<date>.<ext>` when the layer is closed to the caller by now (D-223).",
    }),
    size: z.number().int().nullable().meta({ description: "Bytes; null until it is built." }),
    featureCount: z.number().int().nullable(),
    status: z.enum(JOB_STATUSES).meta({ description: "Its job's status." }),
    progress: z.number().meta({ description: "From 0 to 1." }),
    error: z.string().nullable(),
    jobId: Uuid.nullable(),
    requestedBy: Person.nullable().meta({ description: "Null once the user is deleted." }),
    createdAt: Timestamp,
    expiresAt: Timestamp,
    stale: z.boolean().meta({
      description:
        "The layer's data changed since the export was made. False when the layer is closed to the caller.",
    }),
    downloadable: z.boolean().meta({
      description:
        "The caller can download it now: it is built, not expired, the caller may still export the layer, and what it was made under is still within what they may read.",
    }),
    downloadBlocked: z.enum(DOWNLOAD_BLOCKED).nullable().meta({
      description:
        "Why a built export can't be downloaded; null when it can, and while it is not built. `expired`: past `expiresAt` (an expired export is not listed, so this is seldom seen); `requester_gone`: who asked for it is deleted; `layer_unavailable`: the layer is deleted or closed to the caller, without saying which; `not_allowed`: the caller may no longer export the layer; `access_changed`: the caller's access rule no longer covers what the export was made under.",
    }),
  }),
);

const ExportBodySchema = z.strictObject({ export: ExportSchema });
const LAYER_ID = { id: "The layer's id." };
const EXPORT_ID = { id: "The export's id." };
const layerNotFound = {
  status: 404,
  code: "layer_not_found",
  when: "No such layer, or one the caller cannot read (D-085).",
} as const;
const exportNotFound = {
  status: 404,
  code: "export_not_found",
  when: "No such export that has not expired, or another user's (admins: any).",
} as const;
const notAllowed = {
  status: 403,
  code: "export_not_allowed",
  when: "The caller reads the layer, but no team of theirs may export it (D-099).",
} as const;
const redirect = (what: string) => ({
  302: {
    description: `A redirect to a short-lived signed URL of ${what}. Never cached: each request checks the rights again (D-100).`,
    headers: { Location: "The signed storage URL." },
  },
});
const exportErrors = [
  {
    status: 400,
    code: "invalid_filter",
    when: "The filter or the area does not fit the layer; `errors` says why, with paths in `filter`.",
  },
  notAllowed,
  layerNotFound,
  {
    status: 409,
    code: "use_cog_download",
    when: "A raster layer: download its Cloud-Optimized GeoTIFF from `address` instead (D-105).",
  },
  {
    status: 409,
    code: "layer_not_exportable",
    when: "Not a vector layer from a table or an upload.",
  },
] as const;

export const exportDocs: RouteDoc[] = [
  {
    method: "post",
    path: "/layers/:id/exports/estimate",
    operationId: "estimateExport",
    tag: "Exports",
    summary: "Estimate an export's size",
    description:
      "The planner's estimate of the rows an export with this filter and area would hold; with `exact=true`, the exact count too, under the caller's row rule. A caller under a row rule gets no estimate, as it comes from statistics of every row (D-223). Only the filter fields of the body count; it may be empty.",
    bodyOptional: true,
    lenientQuery: true,
    auth: "user",
    stability: "internal",
    params: LAYER_ID,
    query: EstimateQuery,
    body: EstimateBody,
    responses: {
      200: {
        description: "The estimate, the limit, and the systems offered.",
        schema: z.strictObject({
          estimated: z.number().int().nullable().meta({
            description: "Null when there is none, and for a caller under a row rule.",
          }),
          exact: z.number().int().optional().meta({ description: "With `exact=true`." }),
          limit: z.number().int().meta({ description: "The most features an export may hold." }),
          extraCrs: z
            .array(z.string())
            .meta({ description: "The extra systems besides WGS84, as `EPSG:<code>`." }),
        }),
      },
    },
    errors: [
      ...exportErrors,
      {
        status: 503,
        code: "count_timed_out",
        when: "The exact count took too long; `estimated` and `limit` are in the answer.",
      },
    ],
  },
  {
    method: "post",
    path: "/layers/:id/exports",
    operationId: "createExport",
    tag: "Exports",
    summary: "Export a layer",
    description: [
      "Queues a job that writes the layer to a file, with the caller's row rule applied (D-099), and the filter, area and attributes asked for.",
      "",
      "- Any signed-in user may export a public layer; otherwise a team of theirs needs the export permission, and the file holds the rows those teams read (D-166).",
      "- GeoJSON and KML are always WGS84; other formats take `crs`, WGS84 by default.",
      "- In a CSV, text that a spreadsheet could run as a formula gets an apostrophe in front, column names too (D-265). Every other format has the text as it is.",
      `- At most ${MAX_UNFINISHED_EXPORTS} of a user's exports may be unfinished at once.`,
      "- Follow it with `GET /api/exports/{id}`, then download it from `GET /api/exports/{id}/download`.",
    ].join("\n"),
    auth: "user",
    stability: "stable",
    params: LAYER_ID,
    body: ExportBody,
    bodyExamples: {
      "Parcels in an area, as GeoPackage": {
        format: "gpkg",
        crs: "EPSG:3857",
        attributes: ["parcel_id", "owner_type", "area_m2"],
        area: { bbox: [4.85, 52.33, 4.95, 52.4] },
        filter: { attr: "owner_type", op: "eq", value: "municipal" },
      },
      "Everything, as GeoJSON": { format: "geojson" },
    },
    responses: { 202: { description: "The export, queued.", schema: ExportBodySchema } },
    errors: [
      ...exportErrors,
      {
        status: 400,
        code: "invalid_crs",
        when: "`crs` is not `EPSG:<code>`, or not a system PostGIS knows.",
      },
      {
        status: 400,
        code: "invalid_attributes",
        when: "An attribute is not registered on the layer; `attributes` lists them.",
      },
      {
        status: 409,
        code: "too_many_exports",
        when: `The caller already has ${MAX_UNFINISHED_EXPORTS} unfinished exports.`,
      },
      {
        status: 409,
        code: "layer_busy",
        when: "The layer's fields are being changed, or were a moment ago (D-178).",
      },
    ],
  },
  {
    method: "get",
    path: "/layers/:id/upload/download",
    operationId: "downloadLayerUpload",
    tag: "Exports",
    summary: "Download an uploaded layer's original file",
    description:
      "The file as it was uploaded (D-101). It may hold more than the layer: a publisher gets it only when it is one of their teams' files and they manage every layer made from it; 403 `manage_required` otherwise.",
    auth: "manage",
    stability: "stable",
    params: LAYER_ID,
    responses: redirect("the original file"),
    errors: [
      {
        status: 404,
        code: "original_file_not_found",
        when: "Not an uploaded layer, or its file is gone.",
      },
    ],
  },
  {
    method: "get",
    path: "/uploads/:id/download",
    operationId: "downloadUpload",
    tag: "Uploads",
    summary: "Download an uploaded file",
    description:
      "The file as it was uploaded, also when no layer uses it any more (D-198). A publisher gets a file of their teams when they manage every layer made from it, as `canDownload` says; 403 `manage_required` otherwise.",
    auth: "publisher",
    stability: "stable",
    params: { id: "The upload's id." },
    responses: redirect("the uploaded file"),
    errors: [
      { status: 404, code: "upload_not_found", when: "No such upload." },
      { status: 403, code: "manage_required", when: "It holds a layer the caller doesn't manage." },
      {
        status: 404,
        code: "original_file_not_found",
        when: "The upload is pending or was aborted, or its file is gone.",
      },
    ],
  },
  {
    method: "get",
    path: "/layers/:id/cog/download",
    operationId: "downloadRasterCog",
    tag: "Exports",
    summary: "Download a raster as a Cloud-Optimized GeoTIFF",
    description:
      "An uploaded raster's current build, named `<slug>.tif` (D-105). For anyone who may export the layer.",
    auth: "user",
    stability: "stable",
    params: LAYER_ID,
    responses: redirect("the COG"),
    errors: [
      notAllowed,
      layerNotFound,
      { status: 404, code: "cog_not_found", when: "Not an uploaded raster with a build." },
    ],
  },
  {
    method: "get",
    path: "/exports",
    operationId: "listExports",
    tag: "Exports",
    summary: "List exports",
    description:
      "One page of the caller's exports that have not expired, newest first by default (D-143). An admin with `all=true` sees everyone's. Empty parameters count as absent.",
    auth: "user",
    stability: "stable",
    query: ListQuery,
    responses: {
      200: {
        description: "The page of exports, and how many match.",
        schema: z.strictObject({ exports: z.array(ExportSchema), total: Total }),
      },
    },
  },
  {
    method: "get",
    path: "/exports/:id",
    operationId: "getExport",
    tag: "Exports",
    summary: "Get an export",
    auth: "user",
    stability: "stable",
    params: EXPORT_ID,
    responses: { 200: { description: "The export.", schema: ExportBodySchema } },
    errors: [exportNotFound],
  },
  {
    method: "post",
    path: "/exports/:id/cancel",
    operationId: "cancelExport",
    tag: "Exports",
    summary: "Cancel an export",
    auth: "user",
    stability: "stable",
    params: EXPORT_ID,
    responses: { 200: { description: "The cancelled export.", schema: ExportBodySchema } },
    errors: [
      exportNotFound,
      {
        status: 409,
        code: "export_not_cancellable",
        when: "The export is not queued or running.",
      },
    ],
  },
  {
    method: "delete",
    path: "/exports/:id",
    operationId: "deleteExport",
    tag: "Exports",
    summary: "Delete an export",
    description:
      "Ends downloads at once: the export expires now, and cleanup deletes the file. An unfinished one is cancelled.",
    auth: "user",
    stability: "stable",
    params: EXPORT_ID,
    responses: { 204: { description: "Deleted." } },
    errors: [exportNotFound],
  },
  {
    method: "get",
    path: "/exports/:id/download",
    operationId: "downloadExport",
    tag: "Exports",
    summary: "Download an export",
    description:
      "Checks again that the caller may export the layer: someone whose teams lost the permission cannot download (D-100). What it was made under must also still be within the caller's rights: they now export the whole layer, or their row rules still include every rule the export was made with; an admin always may (D-113, D-166).",
    auth: "user",
    stability: "stable",
    params: EXPORT_ID,
    responses: redirect("the file, named as `filename`"),
    errors: [
      notAllowed,
      {
        ...exportNotFound,
        when: "No such export of the caller's (admins: any).",
      },
      { status: 404, code: "layer_not_found", when: "The export's layer is gone." },
      { status: 404, code: "user_not_found", when: "The user who asked for the export is gone." },
      { status: 409, code: "export_not_ready", when: "The export has no file yet." },
      { status: 410, code: "export_expired", when: "The export expired or was deleted." },
      {
        status: 410,
        code: "export_rights_changed",
        when: "The caller's rights no longer include every row rule the export was made under; export it again.",
      },
    ],
  },
];
