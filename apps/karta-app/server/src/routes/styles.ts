import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import { apiErrorResponse, errorJson } from "../errors.js";
import { named, Timestamp, Uuid } from "../openapi/schemas.js";
import type { RouteDoc } from "../openapi/types.js";
import { MAX_STYLE_NAME, type StyleService, TOP_VALUES } from "../styles/service.js";
import { type LayerPresenter, LayerSchema, presentChanged } from "./layers.js";

/** A style document is small; 2 MB leaves room for big rule sets. */
const MAX_STYLE_BODY = 2 * 1024 * 1024;

const name = z.string().trim().min(1).max(MAX_STYLE_NAME);

const CreateBody = z.strictObject({
  name,
  spec: z.unknown().optional(),
  copyFrom: z.string().min(1).optional(),
});

const UpdateBody = z.strictObject({
  name: name.optional(),
  spec: z.unknown().optional(),
  updatedAt: Timestamp.optional().meta({
    description:
      "The style's `updatedAt` when it was read. With it, the change is refused if the style was changed since, by anyone or by a renamed field (D-178); without it, the last save wins.",
  }),
});

/** Only `classes` is read; other parameters are ignored. */
const StatsQuery = z.object({
  classes: z.coerce
    .number()
    .int()
    .min(2)
    .max(10)
    .default(5)
    .meta({ description: "Classes for the numeric breaks, 2 to 10." }),
});

const invalidBody = (error: z.ZodError) => ({
  error: "invalid_body",
  message: z.prettifyError(error),
});

/**
 * A layer's styles (D-062) and the attribute statistics for the visual
 * editor, under /api. Reads need a layer the user reads; changes and the
 * statistics, which no row rule limits, need `manage` on it (D-171).
 */
export function styleRoutes(styles: StyleService, present: LayerPresenter): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);
  const limit = bodyLimit({
    maxSize: MAX_STYLE_BODY,
    onError: (c) => c.json(errorJson("body_too_large", "The style is larger than 2 MB."), 413),
  });
  routes.use("/layers/:id/styles", limit);
  routes.use("/layers/:id/styles/*", limit);

  routes.get("/layers/:id/styles", async (c) =>
    c.json({ styles: await styles.list(c.req.param("id")) }),
  );

  routes.post("/layers/:id/styles", async (c) => {
    const body = CreateBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    const style = await styles.create(c.req.param("id"), body.data, c.var.user);
    return c.json({ style }, 201);
  });

  routes.get("/layers/:id/styles/:styleId", async (c) =>
    c.json({ style: await styles.get(c.req.param("id"), c.req.param("styleId")) }),
  );

  routes.patch("/layers/:id/styles/:styleId", async (c) => {
    const body = UpdateBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(invalidBody(body.error), 400);
    const style = await styles.update(
      c.req.param("id"),
      c.req.param("styleId"),
      body.data,
      c.var.user,
    );
    return c.json({ style });
  });

  routes.delete("/layers/:id/styles/:styleId", async (c) => {
    await styles.remove(c.req.param("id"), c.req.param("styleId"), c.var.user);
    return c.body(null, 204);
  });

  routes.post("/layers/:id/styles/:styleId/default", async (c) => {
    const layer = await styles.setDefault(c.req.param("id"), c.req.param("styleId"), c.var.user);
    return c.json({ layer: await presentChanged(present, layer, c.var.user) });
  });

  routes.get("/layers/:id/attributes/:name/stats", async (c) => {
    const query = StatsQuery.safeParse({ classes: c.req.query("classes") });
    if (!query.success) {
      return c.json(
        { error: "invalid_query", message: "classes must be an integer from 2 to 10." },
        400,
      );
    }
    return c.json(
      await styles.attributeStats(c.req.param("id"), c.req.param("name"), query.data.classes),
    );
  });

  return routes;
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

/** A style as the API returns it (`StyleJson`). */
export const StyleSchema = named(
  "Style",
  "One of a layer's styles: the MapLibre style layers that draw it (D-062).",
  z.strictObject({
    id: Uuid,
    layerId: Uuid,
    name: z.string(),
    spec: z.unknown().meta({
      description:
        'The style: MapLibre style layers for this layer\'s source, checked against the assembled style when saved. `metadata["karta:legend"]` holds its legend settings (`LegendSettings` in the /pub document, D-161).',
    }),
    isDefault: z.boolean(),
    usedBy: z.number().int().meta({
      description:
        "How many maps chose this style; they fall back to the default if it is deleted.",
    }),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  }),
);

const StyleBody = z.strictObject({ style: StyleSchema });
const STYLE_PARAMS = { id: "The layer's id.", styleId: "The style's id." };
const styleNotFound = {
  status: 404,
  code: "style_not_found",
  when: "No such style on this layer.",
} as const;
const layerNotFound = {
  status: 404,
  code: "layer_not_found",
  when: "No such layer, or one the caller cannot read (D-085).",
} as const;
const tooLarge = {
  status: 413,
  code: "body_too_large",
  when: "The body is larger than 2 MB.",
} as const;
const invalidStyle = {
  status: 422,
  code: "invalid_style",
  when: "`spec` does not validate as part of the layer's assembled style; `message` lists the problems.",
} as const;
const nameTaken = {
  status: 409,
  code: "style_name_taken",
  when: "The layer has another style of that name (case ignored).",
} as const;

export const styleDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/layers/:id/styles",
    operationId: "listStyles",
    tag: "Styles",
    summary: "List a layer's styles",
    description: "The default style first, then by name.",
    auth: "user",
    stability: "stable",
    params: { id: "The layer's id." },
    responses: {
      200: { description: "The styles.", schema: z.strictObject({ styles: z.array(StyleSchema) }) },
    },
    errors: [layerNotFound],
  },
  {
    method: "post",
    path: "/layers/:id/styles",
    operationId: "createStyle",
    tag: "Styles",
    summary: "Add a style",
    description:
      "With `spec`, that style; with `copyFrom`, a copy of another style of the layer; with neither, the layer's starting style. Never bumps the layer revision (D-051).",
    auth: "manage",
    stability: "stable",
    params: { id: "The layer's id." },
    body: CreateBody,
    responses: { 201: { description: "The new style.", schema: StyleBody } },
    errors: [
      { status: 400, code: "invalid_body", when: "Both `spec` and `copyFrom` are given." },
      layerNotFound,
      { status: 422, code: "style_not_found", when: "`copyFrom` is not a style of this layer." },
      nameTaken,
      tooLarge,
      invalidStyle,
    ],
  },
  {
    method: "get",
    path: "/layers/:id/styles/:styleId",
    operationId: "getStyle",
    tag: "Styles",
    summary: "Get a style",
    auth: "user",
    stability: "stable",
    params: STYLE_PARAMS,
    responses: { 200: { description: "The style.", schema: StyleBody } },
    errors: [layerNotFound, styleNotFound],
  },
  {
    method: "patch",
    path: "/layers/:id/styles/:styleId",
    operationId: "updateStyle",
    tag: "Styles",
    summary: "Change a style",
    description: "Renames the style or replaces its spec. Maps that use it change with it.",
    auth: "manage",
    stability: "stable",
    params: STYLE_PARAMS,
    body: UpdateBody,
    responses: { 200: { description: "The changed style.", schema: StyleBody } },
    errors: [
      layerNotFound,
      styleNotFound,
      nameTaken,
      {
        status: 409,
        code: "style_changed",
        when: "`updatedAt` is not the style's: it was changed since it was read.",
      },
      tooLarge,
      invalidStyle,
    ],
  },
  {
    method: "delete",
    path: "/layers/:id/styles/:styleId",
    operationId: "deleteStyle",
    tag: "Styles",
    summary: "Delete a style",
    description: "Maps that used it fall back to the layer's default style.",
    auth: "manage",
    stability: "stable",
    params: STYLE_PARAMS,
    responses: { 204: { description: "Deleted." } },
    errors: [
      layerNotFound,
      styleNotFound,
      {
        status: 409,
        code: "style_is_default",
        when: "It is the default style; make another the default first.",
      },
    ],
  },
  {
    method: "post",
    path: "/layers/:id/styles/:styleId/default",
    operationId: "setDefaultStyle",
    tag: "Styles",
    summary: "Make a style the default",
    description: "Maps that did not choose a style use the default.",
    auth: "manage",
    stability: "stable",
    params: STYLE_PARAMS,
    responses: {
      200: {
        description: "The layer, with its new default.",
        schema: z.strictObject({ layer: LayerSchema }),
      },
    },
    errors: [layerNotFound, styleNotFound],
  },
  {
    method: "get",
    path: "/layers/:id/attributes/:name/stats",
    operationId: "getAttributeStats",
    tag: "Styles",
    summary: "Get an attribute's statistics",
    description: `For the visual style editor: counts, the ${TOP_VALUES} most common values and, for numbers, the range and class breaks. Computed from the whole table, without row rules, under the statement timeout.`,
    auth: "manage",
    stability: "internal",
    params: { id: "The layer's id.", name: "The attribute's name." },
    query: StatsQuery,
    responses: {
      200: {
        description: "The statistics.",
        schema: z.strictObject({
          attribute: z.strictObject({ name: z.string(), type: z.string() }),
          count: z.number().int(),
          nulls: z.number().int(),
          values: z
            .array(z.strictObject({ value: z.unknown(), count: z.number().int() }))
            .meta({ description: "The most common values, most common first." }),
          numeric: z
            .strictObject({
              min: z.number(),
              max: z.number(),
              breaks: z.strictObject({
                equalInterval: z.array(z.number()),
                quantile: z.array(z.number()),
              }),
            })
            .optional()
            .meta({
              description:
                "Numeric attributes with values only. Breaks are the edges between classes: `classes` - 1 numbers.",
            }),
        }),
      },
    },
    errors: [
      layerNotFound,
      {
        status: 404,
        code: "attribute_not_found",
        when: "No such attribute, a layer without a source table, or the column is gone.",
      },
      { status: 503, code: "stats_timed_out", when: "It took longer than the statement timeout." },
    ],
  },
];
