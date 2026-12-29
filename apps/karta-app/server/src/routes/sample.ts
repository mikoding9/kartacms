import { Hono } from "hono";
import { z } from "zod";
import type { AuthEnv, CurrentUser } from "../auth/guard.js";
import { ApiError, apiErrorResponse, errorJson } from "../errors.js";
import { mapActor, type UnreadableLayers } from "../maps/readable.js";
import { named, Uuid } from "../openapi/schemas.js";
import type { ErrorDoc, RouteDoc } from "../openapi/types.js";
import type { SampleService } from "../sample/service.js";
import { tooManyLoads } from "./jobs.js";
import { installationLimitDoc, storageLimitDoc } from "./uploads.js";

const StartBody = z.strictObject({
  teamId: z.uuid().toLowerCase().nullable().optional().meta({
    description:
      "The team that gets the layers, as for an upload: one of the caller's own. An admin may leave it out.",
  }),
});

/** The caller's sample data (D-219), under /api: one's own only, by a session. */
export function sampleRoutes(
  sample: SampleService | undefined,
  unreadable: UnreadableLayers,
): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);
  const service = () => {
    if (!sample) throw new ApiError(503, "unavailable", "There is no sample data here.");
    return sample;
  };
  const actorOf = (user: CurrentUser) => mapActor(user, unreadable);

  routes.get("/sample", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ sample: await service().get(c.var.user.id) });
  });

  routes.post("/sample", async (c) => {
    const body = StartBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(errorJson("invalid_body", z.prettifyError(body.error)), 400);
    const started = await service().start(body.data.teamId ?? null, c.var.user);
    c.set("audit", { title: "Sample data" });
    return c.json({ sample: started }, 201);
  });

  routes.get("/sample/removal", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ removal: await service().look(c.var.user, actorOf(c.var.user)) });
  });

  routes.delete("/sample", async (c) => {
    const { removed, left } = await service().remove(c.var.user, actorOf(c.var.user));
    // The service records what went, also when it stopped half-way.
    c.set("audit", false);
    return c.json({
      removed: {
        map: removed.mapId !== null,
        layers: removed.layerIds.length,
        file: removed.file,
      },
      sample: left,
    });
  });

  return routes;
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

const SampleRef = z.strictObject({ id: Uuid, title: z.string() });

const SampleSchema = named(
  "Sample",
  "The caller's sample data (D-219): an upload, its layers and a finished map.",
  z.strictObject({
    state: z.enum(["loading", "failed", "ready", "removing"]).meta({
      description:
        "`loading` until the map is made; `failed`: it can be loaded again; `removing`: a removal has begun, and something is left.",
    }),
    error: z.string().nullable().meta({ description: "Why it could not be loaded." }),
    progress: z.number().min(0).max(1).meta({ description: "Of the load." }),
    map: SampleRef.nullable().meta({ description: "Null: not made yet, or deleted." }),
    layers: z.array(SampleRef),
    kept: z.boolean().meta({
      description:
        "A removal left only layers that other maps use: there is nothing more to remove now.",
    }),
  }),
);

const SampleRemoval = named(
  "SampleRemoval",
  "What removing the sample data would do now.",
  z.strictObject({
    map: SampleRef.extend({
      public: z.boolean(),
      shared: z.boolean().meta({ description: "With a team, or by a key." }),
    }).nullable(),
    layers: z.array(
      SampleRef.extend({
        public: z.boolean(),
        stays: z.boolean().meta({ description: "Another map uses it. The file stays with it." }),
        usedBy: z.array(SampleRef).meta({ description: "The caller's other maps that use it." }),
        usedByOthers: z.number().int().meta({ description: "How many maps of other people do." }),
      }),
    ),
    changed: z.boolean().meta({
      description:
        "The map was saved, or a layer's styles, rows or attachments changed, since it was made.",
    }),
    unsaved: z.boolean().meta({ description: "The map has changes that nobody saved." }),
    refused: z
      .strictObject({ code: z.string(), message: z.string() })
      .nullable()
      .meta({ description: "Why nothing can be removed now, as `DELETE` would answer." }),
  }),
);

const notFound: ErrorDoc = {
  status: 404,
  code: "sample_not_found",
  when: "The caller has no sample data.",
};

export const sampleDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/sample",
    operationId: "getSample",
    tag: "Account",
    summary: "Get your sample data",
    description: "Null without any.",
    auth: "publisher",
    stability: "internal",
    responses: {
      200: {
        description: "The sample data.",
        schema: z.strictObject({ sample: SampleSchema.nullable() }),
      },
    },
  },
  {
    method: "post",
    path: "/sample",
    operationId: "loadSample",
    tag: "Account",
    summary: "Load the sample data",
    description:
      "Stores a file that comes with the server as an upload of the caller and loads it (D-219). A private map is made once that has succeeded. Each person has it at most once; one that failed is loaded again.",
    auth: "publisher",
    stability: "internal",
    body: StartBody,
    responses: {
      201: {
        description: "It is being loaded.",
        schema: z.strictObject({ sample: SampleSchema }),
      },
    },
    errors: [
      { status: 400, code: "invalid_body", when: "The body is not valid." },
      { status: 409, code: "sample_exists", when: "The caller has sample data already." },
      { status: 403, code: "not_in_team", when: "A non-admin names a team they aren't in." },
      { status: 422, code: "team_required", when: "A non-admin names no team." },
      { status: 422, code: "team_not_found", when: "An admin names a team that doesn't exist." },
      storageLimitDoc("The file is more than you may still store."),
      installationLimitDoc,
      tooManyLoads,
    ],
  },
  {
    method: "get",
    path: "/sample/removal",
    operationId: "getSampleRemoval",
    tag: "Account",
    summary: "See what removing the sample data would do",
    description: "Changes nothing.",
    auth: "publisher",
    stability: "internal",
    responses: {
      200: {
        description: "What would go and what would stay.",
        schema: z.strictObject({ removal: SampleRemoval }),
      },
    },
    errors: [notFound],
  },
  {
    method: "delete",
    path: "/sample",
    operationId: "removeSample",
    tag: "Account",
    summary: "Remove the sample data",
    description:
      "Deletes the map, the layers and the file, and stops a load under way (D-219). A layer that another map uses stays, and the file with it; `sample` is then what is left. Send it again to go on after a failure, or once no other map uses the layer.",
    auth: "publisher",
    stability: "internal",
    responses: {
      200: {
        description: "What went, and what is left.",
        schema: z.strictObject({
          removed: z.strictObject({
            map: z.boolean(),
            layers: z.number().int(),
            file: z.boolean(),
          }),
          sample: SampleSchema.nullable(),
        }),
      },
    },
    errors: [
      notFound,
      { status: 409, code: "sample_starting", when: "The file is just being stored." },
      {
        status: 403,
        code: "admin_required",
        when: "An admin made a key for the map or shared it, and the caller is no admin. Nothing is removed.",
      },
      {
        status: 403,
        code: "row_rule_admin_only",
        when: "A row rule is on one of the layers, and the caller is no admin. Nothing is removed.",
      },
      {
        status: 503,
        code: "sample_removal_stopped",
        when: "Something failed half-way. The same request goes on.",
      },
    ],
  },
];
