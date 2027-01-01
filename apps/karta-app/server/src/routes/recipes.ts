import { RECIPE_LIMITS } from "@karta/job-types/recipe";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import * as schema from "../db/schema.js";
import { ApiError, apiErrorResponse, errorJson } from "../errors.js";
import { jobToJson } from "../jobs/service.js";
import { LayerRefSchema, named, Person, Timestamp, Uuid } from "../openapi/schemas.js";
import type { ErrorDoc, RouteDoc } from "../openapi/types.js";
import type { RecipeService } from "../recipes/service.js";
import { type NamePeople, nameOwn } from "../users/names.js";
import { JobSchema, tooManyLoads } from "./jobs.js";

const RecipeJson = z.record(z.string(), z.unknown()).meta({
  description: [
    `The recipe: \`{version: 1, source, steps}\`. \`source\` is a layer's id. \`steps\` has at most ${RECIPE_LIMITS.steps}, each working on the result of the one before:`,
    "",
    '- `{tool: "filter", where}`: keeps the features that match. `where` is a row rule, as for permissions, here and below.',
    '- `{tool: "buffer", distance}`: the area within so many metres of each feature.',
    '- `{tool: "clip" | "erase", layer, where?}`: the part of each feature inside, or outside, the areas of another layer.',
    '- `{tool: "select", layer, where?, relation, distance?, keep: "matching" | "others"}`: keeps whole features by where they lie.',
    '- `{tool: "join", layer, where?, relation, distance?, take?: [{field, as}], stats?: [{op, field?, as}]}`: adds fields of one matching feature, and numbers over all matching ones.',
    '- `{tool: "dissolve", by: [field], stats?}`: merges the features with the same values.',
    '- `{tool: "slope", unit: "degree" | "percent"}`: the steepness of a raster of heights.',
    `- \`{tool: "contours", interval | levels, as: "lines" | "areas"}\`: lines of equal value of a raster, with the field \`level\`, or the areas between them, with \`level_min\` and \`level_max\`. \`levels\` has at most ${RECIPE_LIMITS.levels} rising values.`,
    '- `{tool: "zonal", layer, measure: "value" | "slope_degree" | "slope_percent", stats: [{op: "mean" | "min" | "max" | "sum", as}]}`: adds numbers over the cells of a raster layer that lie in each area.',
    '- `{tool: "custom", name, inputs, params}`: a tool that the operator installed, from `GET /tools`. `inputs` has a layer for each input but the first, which is the result so far.',
    "",
    "The source may be an uploaded raster of values. Then the first steps are `slope`, if it is needed, and `contours`; everything after them works on features.",
    "",
    `\`relation\` is \`intersects\`, \`within\`, \`contains\` or \`near\`, which needs \`distance\` in metres. \`op\` is \`count\`, \`sum\`, \`avg\`, \`min\` or \`max\`. \`as\` names the new field. A recipe uses at most ${RECIPE_LIMITS.sources} layers.`,
  ].join("\n"),
});
const Follow = z.boolean().meta({
  description:
    "Make the layer again when a source changes, at most once every 10 minutes. Changes made to a registered table outside Karta are seen only when that layer is refreshed.",
});

const CheckBody = z.strictObject({
  // Checked by hand, so that a recipe in the making gets its problems, not a 400.
  recipe: z.unknown().refine((v) => v !== undefined, "recipe is required"),
  layerId: Uuid.optional().meta({ description: "The made layer, when its recipe is changed." }),
});
const CheckBodyDoc = CheckBody.extend({ recipe: RecipeJson });
const CreateBody = z.strictObject({
  title: z.string().trim().min(1).max(200),
  teamId: Uuid.nullable().optional().meta({
    description:
      "The team that gets the layer, to read, export and manage. Required unless the caller is an admin, and then one of the caller's own.",
  }),
  recipe: RecipeJson,
  follow: Follow.default(true),
});
const ChangeBody = z.strictObject({
  recipe: RecipeJson.optional(),
  follow: Follow.optional(),
  run: z.boolean().optional().meta({
    description: "Make the layer again now. Left out: only if the recipe is another one.",
  }),
});

const invalidBody = (error: z.ZodError) => errorJson("invalid_body", z.prettifyError(error));

/** Layers made from other layers (D-253), under /api. */
export function recipeRoutes(
  recipes: RecipeService | undefined,
  people: NamePeople = nameOwn,
): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);
  const service = (): RecipeService => {
    if (recipes) return recipes;
    throw new ApiError(503, "recipes_unavailable", "This replica has no recipes.");
  };
  const body = async (c: Context<AuthEnv>) => await c.req.json().catch(() => undefined);
  const note = (id: string, action: string, details?: Record<string, unknown>) => ({
    entityType: "layer",
    entityId: id,
    action,
    details,
  });

  routes.post("/recipes/check", async (c) => {
    const parsed = CheckBody.safeParse(await body(c));
    if (!parsed.success) return c.json(invalidBody(parsed.error), 400);
    const { recipe, layerId } = parsed.data;
    return c.json(await service().check(recipe, c.var.user, layerId));
  });

  routes.post("/recipes", async (c) => {
    const parsed = CreateBody.safeParse(await body(c));
    if (!parsed.success) return c.json(invalidBody(parsed.error), 400);
    const { teamId = null, ...rest } = parsed.data;
    const job = await service().create({ ...rest, teamId }, c.var.user);
    // The layer has no id until the worker makes it.
    c.set("audit", {
      entityType: "layer",
      entityId: null,
      title: rest.title,
      action: "recipe.create",
      details: { follow: rest.follow, jobId: job.id },
    });
    const json = jobToJson(job, c.var.user);
    await people(c.var.user, [json.createdBy]);
    return c.json({ job: json }, 202);
  });

  routes.get("/layers/:id/recipe", async (c) => {
    const view = await service().get(c.req.param("id"), c.var.user);
    await people(c.var.user, [view.owner]);
    return c.json(view);
  });

  routes.put("/layers/:id/recipe", async (c) => {
    const parsed = ChangeBody.safeParse(await body(c));
    if (!parsed.success) return c.json(invalidBody(parsed.error), 400);
    const id = c.req.param("id");
    const view = await service().change(id, parsed.data, c.var.user);
    const { recipe, follow, run } = parsed.data;
    c.set("audit", note(id, "recipe.update", { recipe: recipe !== undefined, follow, run }));
    await people(c.var.user, [view.owner]);
    return c.json(view);
  });

  routes.post("/layers/:id/recipe/run", async (c) => {
    const id = c.req.param("id");
    const view = await service().run(id, c.var.user);
    c.set("audit", note(id, "recipe.run"));
    await people(c.var.user, [view.owner]);
    return c.json(view, 202);
  });

  routes.delete("/layers/:id/recipe", async (c) => {
    const id = c.req.param("id");
    await service().remove(id, c.var.user);
    c.set("audit", note(id, "recipe.remove"));
    return c.body(null, 204);
  });

  routes.get("/tools", async (c) => c.json({ tools: await service().tools() }));

  routes.get("/layers/:id/made-layers", async (c) =>
    c.json({ layers: await service().madeFrom(c.req.param("id"), c.var.user) }),
  );

  return routes;
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

const Family = z.enum(["point", "line", "polygon"]).nullable().meta({
  description: "Null: mixed, not known, or a raster.",
});
const CheckSchema = z.strictObject({
  steps: z
    .array(
      z.strictObject({
        kind: z.enum(["vector", "raster"]),
        geometryFamily: Family,
        fields: z.array(
          z.strictObject({
            name: z.string(),
            type: z.string().meta({ description: "Of PostgreSQL." }),
          }),
        ),
        categorical: z.literal(true).optional().meta({
          description: "A raster of class codes, which only a custom tool can use.",
        }),
      }),
    )
    .meta({
      description:
        "What the features are: first those of the source, then after each step. A best guess where something is wrong.",
    }),
  problems: z
    .array(
      z.strictObject({
        step: z.number().int().nullable().meta({
          description: "The step's number, from 1; 0 for the source, null for the whole recipe.",
        }),
        path: z.string().meta({
          description: "Where in the step, such as `where.all[0].value` or `stats[1].as`.",
        }),
        message: z.string(),
      }),
    )
    .meta({ description: "Empty: the layer can be made." }),
  sources: z.array(z.strictObject({ id: Uuid, title: z.string() })).meta({
    description: "Of the recipe's layers, those the caller can open.",
  }),
});

const RecipeSchema = named(
  "LayerRecipe",
  "How a layer is made from other layers (D-253).",
  z.strictObject({
    recipe: RecipeJson.meta({
      description:
        "The recipe, as `POST /recipes` takes it. A layer that the caller can't open has a made-up id here, the same as in `sources`, and what the recipe says of its fields is left out or replaced by the new names; a filter on them has no conditions. Such a recipe can't be saved again.",
    }),
    sources: z.array(
      z.strictObject({
        id: Uuid,
        title: z.string().nullable().meta({
          description:
            "Null for a layer the caller can't open. A deleted one keeps its last title.",
        }),
        readable: z.boolean().meta({ description: "The caller can open it." }),
        current: z.boolean().meta({
          description: "It hasn't changed since the layer was made, as far as Karta knows.",
        }),
      }),
    ),
    current: z.boolean().meta({ description: "No source has changed, and none is gone." }),
    follow: Follow,
    stopped: z
      .enum(["row_rule", "source_gone", "no_access", "tool_gone", "tool_changed"])
      .nullable()
      .meta({
        description:
          "Why it is no longer made again by itself: `row_rule` (a team has a row rule on a source), `source_gone` (a source was deleted), `no_access` (the person whose rights it uses can't use a source any more, or was deleted), `tool_gone` (a custom tool is no longer installed), `tool_changed` (a custom tool has changed, and the recipe no longer fits it). Someone with the rights starts it again by saving it or running it.",
      }),
    owner: Person.nullable().meta({
      description:
        "Whose rights the runs use, and whose storage the data counts for: who made it, saved it or ran it last.",
    }),
    madeAt: Timestamp.meta({ description: "When the present data was made." }),
    stepCounts: z.array(z.number().int()).meta({
      description:
        "How many features there were in the source and after each step. Empty when the caller can't open the source, or a team has a row rule on it and the caller is no admin.",
    }),
    bytes: z.number().int().meta({ description: "The size of the data." }),
    usedTools: z
      .array(
        z.strictObject({
          step: z.number().int().meta({ description: "The step's number, from 1." }),
          name: z.string(),
          version: z.string(),
          image: z.string().nullable(),
          manifestHash: z.string(),
          params: z.record(z.string(), z.unknown()).meta({ description: "With the defaults." }),
          inputs: z.record(z.string(), Uuid.nullable()).meta({
            description: "The layer of each input but the first; null: not given.",
          }),
          used: z.record(z.string(), z.unknown()).meta({
            description: "The values it says that it worked with.",
          }),
          notes: z.array(z.string()),
        }),
      )
      .meta({
        description:
          "The custom tools that made the present data. `used` and `notes` are what the tool reports itself: Karta doesn't check them, and they are plain text. `params`, `used` and `notes` are empty when the caller can't open all layers of the recipe, and, but for admins, when one is gone or a team has a row rule on it.",
      }),
    lastRun: z
      .strictObject({
        status: z.enum(schema.scheduleStatus.enumValues),
        startedAt: Timestamp.nullable(),
        endedAt: Timestamp.nullable(),
        error: z.string().nullable(),
        jobId: Uuid.nullable(),
      })
      .nullable()
      .meta({
        description:
          "The last time it was made again; null when it never was. `running` from the request until its job has ended. After one that failed the layer keeps its earlier data.",
      }),
  }),
);

const ToolSchema = z.strictObject({
  name: z.string().meta({ description: "What a recipe's step calls it." }),
  title: z.string(),
  description: z.string().nullable(),
  version: z.string().nullable(),
  image: z.string().nullable().meta({
    description: "The image it runs from, as the operator states it. Karta can't verify it.",
  }),
  state: z.enum(["ok", "unreachable", "invalid"]).meta({
    description:
      "`unreachable`: it didn't answer when Karta last asked. `invalid`: what it says about itself is wrong.",
  }),
  message: z.string().nullable().meta({ description: "Why it can't be used, for people." }),
  seenAt: Timestamp.nullable().meta({ description: "When it last answered." }),
  manifest: z.record(z.string(), z.unknown()).nullable().meta({
    description:
      "Its inputs, parameters and result, as packages/schemas/tools/tool_manifest.schema.json defines them. The last good one; null when there never was one.",
  }),
});

const LAYER_ID = { id: "The layer's id." };
const unavailable: ErrorDoc = {
  status: 503,
  code: "recipes_unavailable",
  when: "This replica has no recipes.",
};
const layerNotFound: ErrorDoc = { status: 404, code: "layer_not_found", when: "No such layer." };
const recipeNotFound: ErrorDoc = {
  status: 404,
  code: "recipe_not_found",
  when: "The layer isn't made from other layers.",
};
const invalidRecipe: ErrorDoc = {
  status: 422,
  code: "invalid_recipe",
  when: "Something is wrong with the recipe, or the caller may not use one of its layers; `problems` says what, as `POST /recipes/check` does.",
};
const noRoom: ErrorDoc = {
  status: 409,
  code: "storage_limit",
  when: "The caller has no room left for the data (D-196).",
};
const installationFull: ErrorDoc = {
  status: 409,
  code: "installation_storage_limit",
  when: "The whole installation has no room left for the data (D-263).",
};
const running: ErrorDoc = {
  status: 409,
  code: "layer_busy",
  when: "The layer is being made again, built, or exported.",
};

const oneAtATime: ErrorDoc = {
  status: 409,
  code: "too_many_loads",
  when: "The caller has as many unfinished loads as they may (D-223). With a storage limit, one layer at a time is made for a person.",
};

const tooOften: ErrorDoc = {
  status: 409,
  code: "made_too_often",
  when: "The layer was made again three times in the last ten minutes. Try again some minutes later.",
};

export const recipeDocs: RouteDoc[] = [
  {
    method: "post",
    path: "/recipes/check",
    operationId: "checkRecipe",
    tag: "Recipes",
    summary: "Check a recipe",
    description:
      "Says what each step of a recipe gives and what is wrong with it. Makes nothing. The answer is 200 with `problems` too.",
    auth: "publisher",
    stability: "experimental",
    body: CheckBodyDoc,
    responses: { 200: { description: "What it comes to.", schema: CheckSchema } },
    errors: [unavailable],
  },
  {
    method: "post",
    path: "/recipes",
    operationId: "createRecipe",
    tag: "Recipes",
    summary: "Make a layer from other layers",
    description:
      "Queues a `recipe_run` job that makes a private, live layer with the starting style (D-253). The sources are vector layers from an upload or a registered table, and uploaded rasters of values whose original file is still there, and the caller needs to read and export all of each. A layer on which any team has a row rule can't be one. To make the layer again on a schedule, set it once the layer is there (`PUT /layers/{id}/schedule`, without `url`).",
    auth: "publisher",
    stability: "experimental",
    body: CreateBody,
    bodyExamples: {
      "Schools within 2 km of a flood zone": {
        title: "Schools near flood zones",
        teamId: "7d1c5f0e-54b6-4a3e-9d53-3a4a4a0a5b7e",
        recipe: {
          version: 1,
          source: "0b8a9c1e-6a35-4c0f-8a51-4d9b8ce5a001",
          steps: [
            {
              tool: "select",
              layer: "0b8a9c1e-6a35-4c0f-8a51-4d9b8ce5a002",
              relation: "near",
              distance: 2000,
              keep: "matching",
            },
          ],
        },
        follow: true,
      },
    },
    responses: {
      202: { description: "The job.", schema: z.strictObject({ job: JobSchema }) },
    },
    errors: [
      {
        status: 403,
        code: "not_in_team",
        when: "The caller isn't an admin or in the team `teamId`.",
      },
      noRoom,
      installationFull,
      oneAtATime,
      tooManyLoads,
      invalidRecipe,
      { status: 422, code: "team_required", when: "Not an admin, and no `teamId`." },
      { status: 422, code: "team_not_found", when: "An admin's `teamId` is no team." },
      unavailable,
    ],
  },
  {
    method: "get",
    path: "/tools",
    operationId: "listTools",
    tag: "Recipes",
    summary: "List the custom tools",
    description:
      "The tools that the operator of this Karta installed, for the `custom` step of a recipe. Titles, descriptions and everything in `manifest` are the tool's own words: plain text, not checked by Karta. Empty on most servers.",
    auth: "publisher",
    stability: "experimental",
    responses: {
      200: {
        description: "The tools, by name.",
        schema: z.strictObject({ tools: z.array(ToolSchema) }),
      },
    },
    errors: [unavailable],
  },
  {
    method: "get",
    path: "/layers/:id/recipe",
    operationId: "getLayerRecipe",
    tag: "Recipes",
    summary: "Get a layer's recipe",
    auth: "manage",
    stability: "experimental",
    params: LAYER_ID,
    responses: { 200: { description: "The recipe.", schema: RecipeSchema } },
    errors: [layerNotFound, recipeNotFound, unavailable],
  },
  {
    method: "put",
    path: "/layers/:id/recipe",
    operationId: "changeLayerRecipe",
    tag: "Recipes",
    summary: "Change a layer's recipe",
    description:
      "What is left out stays. With `recipe` or `run`, the caller needs the same rights as to make the layer, becomes its owner, and starts a stopped recipe again. The layer keeps its style, title, permissions and address, so the result must be of the same kind: points, lines or areas.",
    auth: "manage",
    stability: "experimental",
    params: LAYER_ID,
    body: ChangeBody,
    responses: { 200: { description: "The recipe now.", schema: RecipeSchema } },
    errors: [
      layerNotFound,
      recipeNotFound,
      running,
      tooOften,
      noRoom,
      installationFull,
      oneAtATime,
      invalidRecipe,
      {
        status: 422,
        code: "geometry_changes",
        when: "The result would be points, lines or areas where the layer has another kind.",
      },
      unavailable,
    ],
  },
  {
    method: "post",
    path: "/layers/:id/recipe/run",
    operationId: "runLayerRecipe",
    tag: "Recipes",
    summary: "Make a layer again now",
    description:
      "Asks for a run now. The answer comes at once; `lastRun.status` is `running` until its job has ended. The caller needs the same rights as to make the layer, becomes its owner, and starts a stopped recipe again.",
    auth: "manage",
    stability: "experimental",
    params: LAYER_ID,
    responses: { 202: { description: "The recipe, running.", schema: RecipeSchema } },
    errors: [
      layerNotFound,
      recipeNotFound,
      running,
      tooOften,
      noRoom,
      installationFull,
      oneAtATime,
      invalidRecipe,
      unavailable,
    ],
  },
  {
    method: "delete",
    path: "/layers/:id/recipe",
    operationId: "deleteLayerRecipe",
    tag: "Recipes",
    summary: "Keep a made layer as it is",
    description:
      "Removes the recipe and the layer's schedule. The layer keeps its data, and is an ordinary uploaded layer from then on: its features and fields can be edited, and it isn't made again.",
    auth: "manage",
    stability: "experimental",
    params: LAYER_ID,
    responses: { 204: { description: "Removed." } },
    errors: [layerNotFound, recipeNotFound, running, unavailable],
  },
  {
    method: "get",
    path: "/layers/:id/made-layers",
    operationId: "listMadeLayers",
    tag: "Recipes",
    summary: "List the layers made from a layer",
    description:
      "Those made from it directly and those made from them in turn, as far as the caller can open them, by title: all that may hold its features. When the layer is deleted, or gets a row rule, they keep their data, and those made from it directly aren't made again.",
    auth: "user",
    stability: "experimental",
    params: LAYER_ID,
    responses: {
      200: {
        description: "The layers.",
        schema: z.strictObject({ layers: z.array(LayerRefSchema) }),
      },
    },
    errors: [layerNotFound, unavailable],
  },
];
