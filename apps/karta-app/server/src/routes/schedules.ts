import { Hono } from "hono";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import { APP_NAME } from "../brand.js";
import * as schema from "../db/schema.js";
import { ApiError, apiErrorResponse, errorJson } from "../errors.js";
import { madeByRecipe } from "../openapi/recipe-error.js";
import { named, Person, Timestamp, Uuid } from "../openapi/schemas.js";
import type { RouteDoc } from "../openapi/types.js";
import type { ScheduleService } from "../schedules/service.js";
import { MAX_FAILURES } from "../schedules/state.js";
import { LayerRefSchema } from "./layers.js";

const Every = z.enum(schema.scheduleEvery.enumValues).nullable().meta({
  description: "How often it runs; null: only when someone asks.",
});

const PutBody = z.strictObject({
  url: z.string().trim().min(1).max(4000).optional().meta({
    description:
      "Where the file is: an http(s) address. Left out, the stored one stays. A registered table has none.",
  }),
  header: z
    .strictObject({
      name: z.string().trim().min(1).max(256),
      value: z.string().min(1).max(4000).optional(),
    })
    .nullable()
    .optional()
    .meta({
      description:
        "One request header for the address, such as a token. Left out, or a name without a value: the stored value stays while the address stays the same, and is dropped otherwise. Null removes it.",
    }),
  every: Every,
  atMinute: z.number().int().min(0).max(59).default(0).meta({ description: "UTC." }),
  atHour: z.number().int().min(0).max(23).default(0).meta({
    description: "UTC. For `day` and `week`.",
  }),
  onWeekday: z.number().int().min(1).max(7).default(1).meta({
    description: "From 1, Monday, to 7. For `week`.",
  }),
  enabled: z.boolean().default(true),
});

/** Says what is wrong, field by field, without the values: they may be secrets. */
function invalidBody(error: z.ZodError) {
  const problems = error.issues
    .slice(0, 10)
    .map((i) => `${i.path.join(".") || "body"}: ${i.message}`);
  return errorJson("invalid_body", problems.join("\n"));
}

/** A layer's schedule (D-176), under /api. */
export function scheduleRoutes(schedules: ScheduleService | undefined): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);
  const service = (): ScheduleService => {
    if (schedules) return schedules;
    throw new ApiError(503, "schedules_unavailable", "This replica has no schedules.");
  };
  // What an entry of the audit log says: never the address or the header.
  const note = (id: string, action: string, details?: Record<string, unknown>) => ({
    entityType: "layer",
    entityId: id,
    action,
    details,
  });

  routes.get("/layers/:id/schedule", async (c) =>
    c.json({ schedule: await service().get(c.req.param("id"), c.var.user) }),
  );

  routes.put("/layers/:id/schedule", async (c) => {
    const id = c.req.param("id");
    const body = PutBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    const schedule = await service().set(id, body.data, c.var.user);
    c.set("audit", note(id, "set_schedule", { every: schedule.every, enabled: schedule.enabled }));
    return c.json({ schedule });
  });

  routes.delete("/layers/:id/schedule", async (c) => {
    const id = c.req.param("id");
    const removed = await service().remove(id, c.var.user);
    c.set("audit", removed ? note(id, "remove_schedule") : false);
    return c.body(null, 204);
  });

  routes.post("/layers/:id/schedule/run", async (c) => {
    const id = c.req.param("id");
    const schedule = await service().requestRun(id, c.var.user);
    c.set("audit", note(id, "run_schedule"));
    return c.json({ schedule }, 202);
  });

  routes.get("/schedules/failures", async (c) =>
    c.json({ failures: await service().failures(c.var.user) }),
  );

  return routes;
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

const ScheduleSchema = named(
  "LayerSchedule",
  "How a layer keeps its data up to date by itself (D-176).",
  z.strictObject({
    url: z.string().nullable().meta({ description: "Null for a registered table." }),
    headerName: z.string().nullable(),
    hasHeader: z
      .boolean()
      .meta({ description: "A header is stored. Its value is never returned." }),
    every: Every,
    atMinute: z.number().int(),
    atHour: z.number().int(),
    onWeekday: z.number().int(),
    enabled: z.boolean(),
    stopped: z.boolean().meta({
      description: `${APP_NAME} turned it off after ${MAX_FAILURES} failures in a row. Saving it turns it on again, and so does a run that works.`,
    }),
    nextRunAt: Timestamp.nullable(),
    lastRunAt: Timestamp.nullable().meta({ description: "When the last run started." }),
    endedAt: Timestamp.nullable().meta({
      description: "When the last run ended; null while one is under way.",
    }),
    lastStatus: z.enum(schema.scheduleStatus.enumValues).nullable().meta({
      description:
        "running: from the request until its job has ended; ok: new data; unchanged: the file was the same, so nothing was done; failed: the data is as it was, or, on a published layer, loaded without new tiles; cancelled: someone cancelled it, or its job.",
    }),
    lastError: z.string().nullable(),
    failures: z.number().int().meta({ description: "In a row." }),
    jobId: Uuid.nullable().meta({ description: "The job of the last run, if it started one." }),
    setBy: Person.nullable().meta({
      description: "Who saved it last. It goes on when they leave.",
    }),
  }),
);

const LAYER_ID = { id: "The layer's id." };
const layerNotFound = { status: 404, code: "layer_not_found", when: "No such layer." } as const;
const unavailable = {
  status: 503,
  code: "schedules_unavailable",
  when: "This replica has no schedules.",
} as const;
const running = {
  status: 409,
  code: "schedule_running",
  when: "A run waits or is under way.",
} as const;

export const scheduleDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/layers/:id/schedule",
    operationId: "getLayerSchedule",
    tag: "Layers",
    summary: "Get a layer's schedule",
    auth: "manage",
    stability: "stable",
    params: LAYER_ID,
    responses: {
      200: {
        description: "The schedule; null when the layer has none.",
        schema: z.strictObject({ schedule: ScheduleSchema.nullable() }),
      },
    },
    errors: [layerNotFound, unavailable],
  },
  {
    method: "put",
    path: "/layers/:id/schedule",
    operationId: "setLayerSchedule",
    tag: "Layers",
    summary: "Set a layer's schedule",
    description: [
      "Makes or changes the schedule (D-176). An uploaded layer reloads its file from `url`, as when a person replaces its data; a registered table is refreshed, and built again when it is published. Saving clears the failures and turns a stopped schedule on again; a new address or header also clears the last failure. It doesn't run at once: ask for that with `POST …/schedule/run`. A run that still waits to begin is dropped.",
      "",
      "Row rules, permissions and settings are never changed by a run: a file that lacks a column they need fails it.",
    ].join("\n"),
    auth: "manage",
    stability: "stable",
    params: LAYER_ID,
    body: PutBody,
    bodyExamples: {
      "Every night at 02:30 UTC, with a token": {
        url: "https://data.example.org/parcels.gpkg",
        header: { name: "Authorization", value: "Bearer s3cr3t" },
        every: "day",
        atHour: 2,
        atMinute: 30,
      },
      "A registered table, every hour": { every: "hour" },
    },
    responses: {
      200: {
        description: "The schedule as saved.",
        schema: z.strictObject({ schedule: ScheduleSchema }),
      },
    },
    errors: [
      {
        ...madeByRecipe,
        when: "An address for a layer that is made from other layers: a schedule makes it again from those.",
      },
      {
        status: 400,
        code: "invalid_header",
        when: "The header can't be set, or it has no value and none is stored.",
      },
      {
        status: 403,
        code: "admin_required",
        when: "An admin set the address on a private host, and someone else changes its header. They may still change the times, turn it off, or set another address.",
      },
      layerNotFound,
      { ...running, when: "A run has begun and not ended." },
      {
        status: 409,
        code: "attachments_on",
        when: "An uploaded layer with attachments turned on, or whose features have some: a reload would remove them (D-186).",
      },
      {
        status: 409,
        code: "secrets_key_missing",
        when: "A header's value is given, and the server has no `KARTA_SECRETS_KEY`.",
      },
      {
        status: 422,
        code: "url_not_allowed",
        when: "A new address is not http(s), holds a user name or password, can't be found, or is a private one: only an admin may set those, and only on hosts in `KARTA_PROXY_ALLOW_PRIVATE`. Or the layer is a registered table, which has no address.",
      },
      { status: 422, code: "url_required", when: "An uploaded layer, and no address." },
      { status: 422, code: "schedule_not_supported", when: "A remote layer." },
      {
        status: 429,
        code: "too_many_checks",
        when: "Two other new addresses of the caller are still being looked up.",
      },
      unavailable,
    ],
  },
  {
    method: "delete",
    path: "/layers/:id/schedule",
    operationId: "deleteLayerSchedule",
    tag: "Layers",
    summary: "Remove a layer's schedule",
    description:
      "Also ends a download under way. A job it has already started goes on. The answer is the same when there is no schedule.",
    auth: "manage",
    stability: "stable",
    params: LAYER_ID,
    responses: { 204: { description: "Removed." } },
    errors: [layerNotFound, unavailable],
  },
  {
    method: "post",
    path: "/layers/:id/schedule/run",
    operationId: "runLayerSchedule",
    tag: "Layers",
    summary: "Run a layer's schedule now",
    description:
      "Asks for a run now, also when the schedule is off. The answer comes at once; `lastStatus` is `running` until the run has ended.",
    auth: "manage",
    stability: "stable",
    params: LAYER_ID,
    responses: {
      202: {
        description: "The schedule, running.",
        schema: z.strictObject({ schedule: ScheduleSchema }),
      },
    },
    errors: [
      layerNotFound,
      { status: 404, code: "schedule_not_found", when: "The layer has no schedule." },
      running,
      {
        status: 409,
        code: "replace_active",
        when: "A replace or build of the layer is queued or running.",
      },
      {
        status: 409,
        code: "attachments_lost",
        when: "The layer's features have photos or PDFs, which a reload would remove (D-186).",
      },
      unavailable,
    ],
  },
  {
    method: "get",
    path: "/schedules/failures",
    operationId: "listScheduleFailures",
    tag: "Layers",
    summary: "List failing schedules",
    description:
      "The layers the caller manages whose schedule failed at its last run, newest first, at most 20. One that a person turned off is left out.",
    auth: "publisher",
    stability: "internal",
    responses: {
      200: {
        description: "The failures.",
        schema: z.strictObject({
          failures: z.array(
            z.strictObject({
              layer: LayerRefSchema,
              endedAt: Timestamp.meta({ description: "When the run ended." }),
              error: z.string().nullable(),
              failures: z.number().int(),
              stopped: z.boolean(),
              jobId: Uuid.nullable().meta({
                description: "The job that failed; null when the run failed before it had one.",
              }),
            }),
          ),
        }),
      },
    },
    errors: [unavailable],
  },
];
