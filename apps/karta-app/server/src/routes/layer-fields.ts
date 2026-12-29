import { Hono } from "hono";
import { z } from "zod";
import type { AuthEnv, CurrentUser } from "../auth/guard.js";
import { apiErrorResponse, errorJson } from "../errors.js";
import { type JobRow, jobToJson } from "../jobs/service.js";
import { madeByRecipe } from "../openapi/recipe-error.js";
import { Uuid } from "../openapi/schemas.js";
import type { RouteDoc } from "../openapi/types.js";
import { STYLE_USES } from "../registry/columns.js";
import {
  type FieldChangeService,
  GEOMETRY_TYPES,
  USAGE_SETTINGS,
} from "../registry/field-changes.js";
import { FIELD_TYPES, MAX_FIELDS, MAX_NAME_BYTES } from "../registry/field-names.js";
import { type NamePeople, nameOwn } from "../users/names.js";
import { JobSchema } from "./jobs.js";

// What a name may be is `invalid_field_name`'s to say; this only bounds the text.
const FieldName = z
  .string()
  .max(1000)
  .meta({
    description: `Trimmed; 1 to ${MAX_NAME_BYTES} bytes in UTF-8, unique on the layer whatever the case. Not \`{\`, \`}\` or a control character, nor a name PostgreSQL or the app keeps for itself.`,
  });
const FieldTypeJson = z.enum(FIELD_TYPES).meta({
  description:
    "In PostgreSQL: text, bigint, double precision, boolean, date and timestamp with time zone. It can't be changed afterwards.",
});
const AddBody = z.strictObject({ name: FieldName, type: FieldTypeJson });
const RenameBody = z.strictObject({ name: FieldName });
const EmptyBody = z.strictObject({
  title: z.string().trim().min(1).max(200),
  teamId: Uuid.nullable().optional().meta({
    description:
      "The team that gets the layer, in full read, export, write and manage (D-169). Required unless the caller is an admin, and then one of the caller's own.",
  }),
  geometryType: z
    .enum(GEOMETRY_TYPES)
    .meta({ description: "The table takes the multi form: MultiPoint and so on." }),
  fields: z
    .array(AddBody)
    .max(5000)
    .meta({ description: `In order; may be empty, and at most ${MAX_FIELDS}.` }),
});

const invalidBody = (error: z.ZodError) => errorJson("invalid_body", z.prettifyError(error));

/**
 * The fields of an uploaded layer (D-178) and layers that start empty (D-179),
 * under /api. The worker makes each change: an answer holds its job.
 */
export function layerFieldRoutes(
  fields: FieldChangeService,
  people: NamePeople = nameOwn,
): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  const accepted = async (job: JobRow, user: CurrentUser) => {
    const json = jobToJson(job, user);
    await people(user, [json.createdBy]);
    return { job: json };
  };
  routes.onError(apiErrorResponse);

  routes.post("/layers/empty", async (c) => {
    const body = EmptyBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    const { teamId = null, ...rest } = body.data;
    const job = await fields.createEmpty({ ...rest, teamId }, c.var.user);
    // The layer has no id until the worker makes it.
    c.set("audit", { title: body.data.title, entityId: null, details: { empty: true } });
    return c.json(await accepted(job, c.var.user), 202);
  });

  routes.post("/layers/:id/fields", async (c) => {
    const body = AddBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    const job = await fields.add(c.req.param("id"), body.data, c.var.user);
    const name = body.data.name.trim();
    c.set("audit", { title: name, entityId: name, details: { type: body.data.type } });
    return c.json(await accepted(job, c.var.user), 202);
  });

  routes.patch("/layers/:id/fields/:name", async (c) => {
    const body = RenameBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    const name = c.req.param("name");
    const job = await fields.rename(c.req.param("id"), name, body.data.name, c.var.user);
    c.set("audit", {
      action: "rename",
      title: name,
      entityId: name,
      details: { newName: body.data.name.trim() },
    });
    return c.json(await accepted(job, c.var.user), 202);
  });

  routes.delete("/layers/:id/fields/:name", async (c) => {
    const name = c.req.param("name");
    const job = await fields.remove(c.req.param("id"), name, c.var.user);
    c.set("audit", { title: name, entityId: name });
    return c.json(await accepted(job, c.var.user), 202);
  });

  routes.get("/layers/:id/fields/:name/usage", async (c) =>
    c.json(await fields.usage(c.req.param("id"), c.req.param("name"), c.var.user)),
  );

  return routes;
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

const JobAccepted = z.strictObject({ job: JobSchema });
const UsageJson = z.strictObject({
  styles: z
    .array(
      z.strictObject({
        id: Uuid,
        name: z.string(),
        uses: z.array(z.enum(STYLE_USES)).meta({
          description:
            "What the style uses the field for (D-229). Without the field, `look` (a colour, a size, an icon) is drawn as if the value were empty; raised shapes whose `height` it is lie flat, those whose `base` it is start on the ground, and a heat map that takes its `weight` from it is empty (D-234); the draw `order` (D-232) no longer follows it, a `label` no longer shows it or goes by it, and what a `filter` picks is not drawn.",
        }),
      }),
    )
    .meta({ description: "The layer's styles that name the field." }),
  maps: z
    .array(z.strictObject({ id: Uuid, title: z.string() }))
    .meta({ description: "Maps whose filter on the layer names it, that the caller can open." }),
  otherMaps: z.number().int().meta({ description: "How many more, that the caller can't open." }),
  mapBlocks: z.number().int().meta({
    description: "Maps with a number, chart or filter of it on their page (D-211): how many.",
  }),
  mapStyles: z.number().int().meta({
    description:
      "How many maps have a style of their own for the layer (D-205) that names it. They don't keep the field from being removed, as the layer's styles don't.",
  }),
  mapStyleUses: z.array(z.enum(STYLE_USES)).meta({
    description: "What those styles use it for, all together; as `uses` of a style.",
  }),
  rowRules: z.number().int().meta({ description: "How many row rules name it." }),
  settings: z.array(z.enum(USAGE_SETTINGS)).meta({
    description:
      "The layer's settings that name it: `fields` (how it is shown, or the popup's title), `search`, `time`, `featureId`.",
  }),
});

const LAYER_ID = { id: "The layer's id." };
const FIELD_PARAMS = { ...LAYER_ID, name: "The field's exact name." };
const manageRequired = {
  status: 403,
  code: "manage_required",
  when: "None of the caller's teams manages the layer (D-169).",
} as const;
const layerNotFound = {
  status: 404,
  code: "layer_not_found",
  when: "No such layer, or one the caller can't read.",
} as const;
const fieldNotFound = {
  status: 404,
  code: "field_not_found",
  when: "The layer has no such field. The key and the geometry are not fields.",
} as const;
const notSupported = {
  status: 422,
  code: "fields_not_supported",
  when: "Not an uploaded vector layer.",
} as const;
const invalidName = {
  status: 422,
  code: "invalid_field_name",
  when: "The name is empty, too long, reserved, or has a character it can't have.",
} as const;
const taken = {
  status: 409,
  code: "field_name_taken",
  when: "Another column has the name (case ignored), or a row rule still uses it.",
} as const;
const tooMany = {
  status: 422,
  code: "too_many_fields",
  when: `The layer would have more than ${MAX_FIELDS} fields.`,
} as const;
const scheduled = {
  status: 409,
  code: "layer_scheduled",
  when: "The layer reloads its data from an address.",
} as const;
const busy = (also: string) =>
  ({
    status: 409,
    code: "layer_busy",
    when: `A replace, a build${also} or another field change of the layer is queued or running, or the name was another field's until a moment ago.`,
  }) as const;

export const layerFieldDocs: RouteDoc[] = [
  {
    method: "post",
    path: "/layers/empty",
    operationId: "createEmptyLayer",
    tag: "Layers",
    summary: "Create an empty layer",
    description:
      "Queues a `layer_create` job that makes a table with these fields, and a private, live layer in WGS84 with the starting style (D-179). When it succeeds, the job's `layerId` holds the layer. Features are then added through the item API; a file can replace the layer's data later.",
    auth: "publisher",
    stability: "stable",
    body: EmptyBody,
    responses: { 202: { description: "The job.", schema: JobAccepted } },
    errors: [
      {
        status: 403,
        code: "not_in_team",
        when: "The caller isn't an admin or in the team `teamId`.",
      },
      { status: 422, code: "team_required", when: "Not an admin, and no `teamId`." },
      { status: 422, code: "team_not_found", when: "An admin's `teamId` is no team." },
      invalidName,
      taken,
      tooMany,
    ],
  },
  {
    method: "post",
    path: "/layers/:id/fields",
    operationId: "addLayerField",
    tag: "Layers",
    summary: "Add a field",
    description:
      "Queues a `layer_fields` job that adds a column to an uploaded layer's table, empty for every feature (D-178). Values that an earlier, removed field of that name left in the edit log are deleted. A published layer is then built again.",
    auth: "manage",
    stability: "stable",
    params: LAYER_ID,
    body: AddBody,
    responses: { 202: { description: "The job.", schema: JobAccepted } },
    errors: [
      manageRequired,
      layerNotFound,
      notSupported,
      invalidName,
      taken,
      tooMany,
      scheduled,
      madeByRecipe,
      busy(""),
    ],
  },
  {
    method: "patch",
    path: "/layers/:id/fields/:name",
    operationId: "renameLayerField",
    tag: "Layers",
    summary: "Rename a field",
    description:
      "Queues a `layer_fields` job that renames the column and, in the same transaction, everything that names it: styles, settings, the filters of maps, row rules and the edit log, where values that an earlier, removed field left under the new name are deleted (D-178). To change only what people read, give the field a label instead (`PATCH /layers/{id}`, `fields`).",
    auth: "manage",
    stability: "stable",
    params: FIELD_PARAMS,
    body: RenameBody,
    responses: { 202: { description: "The job.", schema: JobAccepted } },
    errors: [
      manageRequired,
      layerNotFound,
      fieldNotFound,
      notSupported,
      invalidName,
      taken,
      {
        status: 409,
        code: "layer_published",
        when: "The layer is published: its file has the old name. Switch it to live or cached first.",
      },
      scheduled,
      madeByRecipe,
      busy(", an export"),
    ],
  },
  {
    method: "delete",
    path: "/layers/:id/fields/:name",
    operationId: "removeLayerField",
    tag: "Layers",
    summary: "Remove a field",
    description:
      "Queues a `layer_fields` job that drops the column with its values, for good (D-178). Settings that name it are cleared, and exports made under a row rule on it can't be downloaded any more; its earlier values stay in the edit log, and styles stay, and the job's result lists those that name it. A published layer is then built again.",
    auth: "manage",
    stability: "stable",
    params: FIELD_PARAMS,
    responses: { 202: { description: "The job.", schema: JobAccepted } },
    errors: [
      manageRequired,
      layerNotFound,
      fieldNotFound,
      notSupported,
      {
        status: 409,
        code: "field_in_use",
        when: "A row rule or a map's filter names the field, or it is the feature id. The answer has the `usage`, as `GET …/usage` gives it.",
      },
      scheduled,
      madeByRecipe,
      busy(", an export"),
    ],
  },
  {
    method: "get",
    path: "/layers/:id/fields/:name/usage",
    operationId: "getLayerFieldUsage",
    tag: "Layers",
    summary: "What uses a field",
    description:
      "What names the field, to show before it is renamed or removed (D-178). Maps the caller can't open are only counted.",
    auth: "manage",
    stability: "stable",
    params: FIELD_PARAMS,
    responses: { 200: { description: "What uses it.", schema: UsageJson } },
    errors: [manageRequired, layerNotFound, fieldNotFound, notSupported],
  },
];
