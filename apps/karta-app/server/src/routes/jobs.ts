import { Hono } from "hono";
import { z } from "zod";
import type { AuthEnv, CurrentUser } from "../auth/guard.js";
import { APP_NAME } from "../brand.js";
import { apiErrorResponse, errorJson } from "../errors.js";
import {
  JOB_SORTS,
  JOB_STATUSES,
  JOB_TYPES,
  type JobJson,
  type JobLayer,
  type JobRow,
  type JobService,
  jobToJson,
} from "../jobs/service.js";
import { LayerRefSchema, named, Person, Timestamp, Uuid } from "../openapi/schemas.js";
import type { ErrorDoc, RouteDoc } from "../openapi/types.js";
import { type NamePeople, nameOwn } from "../users/names.js";
import { anyOf, Limit, Offset, parseListQuery, Search, sortParam, Total } from "./list-query.js";

export const tooManyLoads: ErrorDoc = {
  status: 409,
  code: "too_many_loads",
  when: "The person has as many files waiting or being loaded as `KARTA_USER_UNFINISHED_LOADS` allows, 100 by default (D-223). Try again when some are finished.",
};

/** An SRID as people choose it; whether PostGIS knows it is the service's to say. */
export const SourceSrid = z.number().int().min(1).max(999_999);

const RetryBody = z.strictObject({
  sourceSrid: SourceSrid.optional().meta({
    description:
      "For a `vector_ingest` of any file but KML and KMZ: the SRID of the coordinate system to read its coordinates in, one PostGIS knows (D-281). It converts nothing.",
  }),
});

const ListQuery = z.strictObject({
  status: anyOf(JOB_STATUSES, "jobs with this status").optional(),
  type: anyOf(JOB_TYPES, "jobs of this type").optional(),
  // Maintenance jobs (the tile-cache purge) are hidden unless asked for (D-076).
  maintenance: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional()
    .meta({ description: "`true`: include maintenance jobs." }),
  // The caller's own jobs (D-145), for the panel's notifications.
  mine: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional()
    .meta({ description: "`true`: only the jobs the caller started." }),
  // For the notifications: what schedules do all day isn't news (D-176), nor is each photo (D-186).
  routine: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional()
    .meta({
      description:
        "`false`: leave out succeeded jobs that aren't news: those nobody started, such as those of a layer's schedule (D-176), `attachment_process`, whoever added the photo or PDF (D-186), `drop_uploaded_table` (D-198), and `attachment_import_read` of others (D-190). The caller's own `attachment_import_read` are then listed without `maintenance`: their preview waits for an answer.",
    }),
  q: Search("the type, the error message or `subject`").optional(),
  sort: sortParam(JOB_SORTS, "-created").optional(),
  limit: Limit.optional(),
  offset: Offset.optional(),
});

/** The jobs table, read and steered from the admin panel (rule 8, D-061). */
export function jobRoutes(jobs: JobService, people: NamePeople = nameOwn): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);

  const present = async (
    job: JobRow,
    user: CurrentUser,
  ): Promise<{ job: JobJson; layers: JobLayer[] }> => {
    const layers = await jobs.layersOf(job, user);
    const json = jobToJson(job, user, layers);
    await people(user, [json.createdBy]);
    return { job: json, layers };
  };

  routes.get("/jobs", async (c) => {
    const parsed = parseListQuery(c, ListQuery);
    if ("response" in parsed) return parsed.response;
    const { mine, ...filter } = parsed.data;
    const user = c.var.user;
    const page = await jobs.list(mine ? { ...filter, createdBy: user.id } : filter, user);
    const list = page.jobs.map((j) => ({ ...jobToJson(j, user), subject: j.subject }));
    await people(
      user,
      list.map((j) => j.createdBy),
    );
    return c.json({ jobs: list, total: page.total });
  });

  routes.get("/jobs/:id", async (c) =>
    c.json(await present(await jobs.get(c.req.param("id"), c.var.user), c.var.user)),
  );

  routes.post("/jobs/:id/retry", async (c) => {
    const raw = await c.req.text();
    let json: unknown;
    try {
      json = raw.trim() === "" ? {} : JSON.parse(raw);
    } catch {
      json = undefined;
    }
    const body = RetryBody.safeParse(json);
    if (!body.success) {
      return c.json(errorJson("invalid_body", z.prettifyError(body.error)), 400);
    }
    const job = await jobs.retry(c.req.param("id"), c.var.user, body.data);
    return c.json(await present(job, c.var.user));
  });

  routes.post("/jobs/:id/cancel", async (c) =>
    c.json(await present(await jobs.cancel(c.req.param("id"), c.var.user), c.var.user)),
  );

  return routes;
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

/** A job as the API returns it (`JobJson`): no payload, no run id of the queue. */
export const JobSchema = named(
  "Job",
  `A background job. ${APP_NAME} owns the record (rule 8): its status, progress and result are the source of truth.`,
  z.strictObject({
    id: Uuid,
    type: z.enum(JOB_TYPES).meta({
      description:
        "What the job does; the payload schema of the same name is in packages/schemas/jobs.",
    }),
    status: z.enum(JOB_STATUSES),
    progress: z.number().meta({ description: "From 0 to 1." }),
    layerId: Uuid.nullable().meta({
      description:
        "The layer it works on. For one that makes several layers, the first of them; see `layerIds`.",
    }),
    layerIds: z.array(Uuid).meta({
      description:
        "The layers it made, or whose data it loaded: by `vector_ingest`, `raster_build` and `layer_create`. Empty until there are any, and for other jobs.",
    }),
    uploadId: Uuid.nullable(),
    result: z.unknown().meta({
      description:
        'Internal: what the job noted, by type; null until it ends. It may change without notice. Use `layerIds` for the layers. After a failed `vector_ingest`, `problem: "coordinate_system"` says that the file names no coordinate system, or one that can\'t be right: retry the job with `sourceSrid` (D-281).',
    }),
    error: z.string().nullable(),
    attempts: z.number().int(),
    createdAt: Timestamp,
    startedAt: Timestamp.nullable(),
    finishedAt: Timestamp.nullable(),
    createdBy: Person.nullable().meta({
      description:
        "Who started it; null for the system, and once the person is deleted. Admins see every name, others only their own.",
    }),
  }),
);

const ListedJobSchema = JobSchema.extend({
  subject: z.string().nullable().meta({
    description:
      "What the job is about: the title of its layer, the name of its file, or of the font or icon set it builds. Null when it has none any more, or the caller may not see them.",
  }),
});

const JobBody = z.strictObject({
  job: JobSchema,
  layers: z.array(LayerRefSchema).meta({
    description:
      "The layers of `layerId` and `layerIds`, in that order, with their titles. One that was deleted, or that the caller doesn't read, is left out.",
  }),
});
const jobNotFound = { status: 404, code: "job_not_found", when: "No such job." } as const;

export const jobDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/jobs",
    operationId: "listJobs",
    tag: "Jobs",
    summary: "List jobs",
    description:
      "One page, newest first by default (D-143). Maintenance jobs (`tile_cache_purge`, `cleanup`, `attachment_process`, one for each photo or PDF, and `attachment_import_read`) are left out unless `maintenance=true` or `type` names them. Empty parameters count as absent. A publisher sees the jobs they started and those of layers they manage (D-169).",
    auth: "publisher",
    stability: "stable",
    query: ListQuery,
    responses: {
      200: {
        description: "The page of jobs, and how many match.",
        schema: z.strictObject({ jobs: z.array(ListedJobSchema), total: Total }),
      },
    },
  },
  {
    method: "get",
    path: "/jobs/:id",
    operationId: "getJob",
    tag: "Jobs",
    summary: "Get a job",
    auth: "publisher",
    stability: "stable",
    params: { id: "The job's id." },
    responses: { 200: { description: "The job.", schema: JobBody } },
    errors: [jobNotFound],
  },
  {
    method: "post",
    path: "/jobs/:id/retry",
    operationId: "retryJob",
    tag: "Jobs",
    summary: "Retry a job",
    description:
      "Puts a failed or cancelled job back to `queued` and starts a new run. Retrying a `vector_ingest` loads its upload again from the start. A publisher retries only what they could start now, and their retry of a replace never removes a row rule (D-169). With `sourceSrid`, the file's coordinates are read in that coordinate system (D-281); without it, one chosen earlier stays.",
    auth: "publisher",
    stability: "stable",
    params: { id: "The job's id." },
    bodyOptional: true,
    body: RetryBody,
    bodyExamples: { "Load the file in the system it is in": { sourceSrid: 32748 } },
    responses: { 200: { description: "The job, queued again.", schema: JobBody } },
    errors: [
      jobNotFound,
      {
        status: 403,
        code: "manage_required",
        when: "The caller can no longer do what the job does: they don't manage its layer (404 `layer_not_found` when they can't read it either). For an upload, `not_in_team`.",
      },
      { status: 403, code: "admin_required", when: "The job is of a kind only admins retry." },
      {
        status: 403,
        code: "not_in_team",
        when: "The caller left the team that gets the new layers.",
      },
      {
        status: 409,
        code: "job_not_retryable",
        when: "The job is not failed or cancelled, or is never retried: a scheduled cleanup (the next one runs on schedule), an export (start a new one), an attachment (add the file again) or an import of photos (send the zip again); or its uploaded file was deleted (D-156). `message` says which.",
      },
      {
        status: 409,
        code: "replace_active",
        when: "The job replaces or reprocesses a layer's data, and another load or build of that layer is queued or running (D-116).",
      },
      {
        status: 409,
        code: "attachments_lost",
        when: "The job replaces a layer's data, and the features have photos or PDFs (D-186), also when the replace was agreed to with `dropAttachments`: others may have been added since. `count` says how many. Start a new replace instead.",
      },
      {
        status: 409,
        code: "import_active",
        when: "The job replaces a layer's data while photos from a zip are being added (D-190).",
      },
      {
        status: 409,
        code: "layer_busy",
        when: "The job changes the layer's fields and a replace, build, export or other field change is queued or running; or it loads or builds the layer and a field change is (D-178).",
      },
      tooManyLoads,
      {
        status: 400,
        code: "invalid_body",
        when: "`sourceSrid` is given for a job that isn't a `vector_ingest`, or whose file is a KML or a KMZ.",
      },
      {
        status: 422,
        code: "srid_not_found",
        when: "PostGIS does not know the `sourceSrid` coordinate system.",
      },
    ],
  },
  {
    method: "post",
    path: "/jobs/:id/cancel",
    operationId: "cancelJob",
    tag: "Jobs",
    summary: "Cancel a job",
    description:
      "Marks a queued or running job cancelled and stops its run. Cancelling a `vector_ingest` marks its upload failed; retrying the job puts it back. A publisher cancels their own jobs and those of layers they manage.",
    auth: "publisher",
    stability: "stable",
    params: { id: "The job's id." },
    responses: { 200: { description: "The cancelled job.", schema: JobBody } },
    errors: [
      jobNotFound,
      {
        status: 409,
        code: "job_not_cancellable",
        when: "The job is not queued or running.",
      },
    ],
  },
];
