import { Hono } from "hono";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import { APP_NAME } from "../brand.js";
import { apiErrorResponse } from "../errors.js";
import { JOB_STATUSES, JOB_TYPES, type JobService, jobToJson } from "../jobs/service.js";
import { named, Timestamp, Uuid } from "../openapi/schemas.js";
import type { RouteDoc } from "../openapi/types.js";

const ListQuery = z.strictObject({
  status: z.enum(JOB_STATUSES).optional(),
  type: z.string().min(1).max(100).optional(),
  // Maintenance jobs (the tile-cache purge) are hidden unless asked for (D-076).
  maintenance: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

/** The jobs table, read and steered from the admin panel (rule 8, D-061). */
export function jobRoutes(jobs: JobService): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);

  routes.get("/jobs", async (c) => {
    // Empty parameters (`?status=`) count as absent.
    const query = Object.fromEntries(Object.entries(c.req.query()).filter(([, v]) => v !== ""));
    const parsed = ListQuery.safeParse(query);
    if (!parsed.success) {
      return c.json({ error: "invalid_query", message: z.prettifyError(parsed.error) }, 400);
    }
    const rows = await jobs.list(parsed.data);
    return c.json({ jobs: rows.map(jobToJson) });
  });

  routes.get("/jobs/:id", async (c) =>
    c.json({ job: jobToJson(await jobs.get(c.req.param("id"))) }),
  );

  routes.post("/jobs/:id/retry", async (c) =>
    c.json({ job: jobToJson(await jobs.retry(c.req.param("id"))) }),
  );

  routes.post("/jobs/:id/cancel", async (c) =>
    c.json({ job: jobToJson(await jobs.cancel(c.req.param("id"))) }),
  );

  return routes;
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

/** A job as the API returns it (`JobJson`): no payload, no Hatchet run id. */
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
    layerId: Uuid.nullable(),
    uploadId: Uuid.nullable(),
    result: z
      .unknown()
      .meta({ description: "What the job produced, by type; null until it ends." }),
    error: z.string().nullable(),
    attempts: z.number().int(),
    createdAt: Timestamp,
    startedAt: Timestamp.nullable(),
    finishedAt: Timestamp.nullable(),
    createdBy: Uuid.nullable().meta({
      description: "The user who started it; null for the system.",
    }),
  }),
);

const JobBody = z.strictObject({ job: JobSchema });
const jobNotFound = { status: 404, code: "job_not_found", when: "No such job." } as const;

export const jobDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/jobs",
    operationId: "listJobs",
    tag: "Jobs",
    summary: "List jobs",
    description:
      "Newest first, 50 by default. Maintenance jobs (`tile_cache_purge`, `cleanup`) are left out unless `maintenance=true` or `type` names them. Empty parameters count as absent.",
    auth: "admin",
    query: ListQuery,
    responses: {
      200: { description: "The jobs.", schema: z.strictObject({ jobs: z.array(JobSchema) }) },
    },
  },
  {
    method: "get",
    path: "/jobs/:id",
    operationId: "getJob",
    tag: "Jobs",
    summary: "Get a job",
    auth: "admin",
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
      "Puts a failed or cancelled job back to `queued` and starts a new run. Retrying a `vector_ingest` loads its upload again from the start.",
    auth: "admin",
    params: { id: "The job's id." },
    responses: { 200: { description: "The job, queued again.", schema: JobBody } },
    errors: [
      jobNotFound,
      {
        status: 409,
        code: "job_not_retryable",
        when: "The job is not failed or cancelled, or is never retried: a scheduled sweep or cleanup (the next one runs on schedule), or an export (start a new one). `message` says which.",
      },
      {
        status: 409,
        code: "replace_active",
        when: "The job replaces or reprocesses a layer's data, and another load or build of that layer is queued or running (D-116).",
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
      "Marks a queued or running job cancelled and stops its run. Cancelling a `vector_ingest` marks its upload failed; retrying the job puts it back.",
    auth: "admin",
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
