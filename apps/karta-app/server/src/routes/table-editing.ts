import { Hono } from "hono";
import { z } from "zod";
import type { AuthEnv } from "../auth/guard.js";
import { apiErrorResponse, errorJson } from "../errors.js";
import { named, Timestamp, Uuid } from "../openapi/schemas.js";
import type { ErrorDoc, RouteDoc } from "../openapi/types.js";
import type { TableEditingService } from "../registry/table-editing.js";

const PutBody = z.discriminatedUnion("unlocked", [
  z.strictObject({
    unlocked: z.literal(true),
    fingerprint: z.string().min(1).max(200).meta({
      description: "`fingerprint` of the answer the admin read.",
    }),
  }),
  z.strictObject({ unlocked: z.literal(false) }),
]);

/** Whether the features of a registered table can be changed (D-192), under /api. For admins. */
export function tableEditingRoutes(editing: TableEditingService): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);

  routes.get("/layers/:id/editing", async (c) =>
    c.json({ editing: await editing.get(c.req.param("id")) }),
  );

  routes.put("/layers/:id/editing", async (c) => {
    const id = c.req.param("id");
    const body = PutBody.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json(errorJson("invalid_body", z.prettifyError(body.error)), 400);
    const { editing: now, title, changed } = await editing.set(id, body.data, c.var.user);
    c.set(
      "audit",
      changed && {
        entityType: "layer",
        entityId: id,
        title,
        action: body.data.unlocked ? "allow_editing" : "lock_editing",
        // What the admin was shown, for whoever asks later why a trigger ran.
        details: body.data.unlocked
          ? {
              fields: now.fields.filter((f) => f.editable).map((f) => f.name),
              shape: now.shape.editable,
              triggers: now.triggers.map((t) => `${t.table}: ${t.name}`),
              sharedLogin: now.sharedLogin,
            }
          : undefined,
      },
    );
    return c.json({ editing: now });
  });

  return routes;
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

const COLUMN_REASONS = [
  "missing",
  "feature_id",
  "primary_key",
  "generated",
  "identity",
  "referenced",
  "no_grant",
] as const;

const TableEditingSchema = named(
  "TableEditing",
  "Whether the features of a registered table can be changed, and what the table allows (D-192).",
  z.strictObject({
    state: z.enum(["locked", "unlocked", "paused"]).meta({
      description: "`paused`: unlocked, but `problems` says why nothing can be changed now.",
    }),
    problems: z
      .array(
        z.strictObject({
          code: z.enum([
            "table_missing",
            "not_a_table",
            "inherited",
            "has_rules",
            "row_security",
            "columns_changed",
            "no_feature_id",
            "no_grant",
            "nothing_to_change",
          ]),
          message: z.string(),
        }),
      )
      .meta({ description: "What rules the table out; empty when it can be unlocked." }),
    tableReplaced: z.boolean().meta({
      description:
        "The table was dropped and made again since it was unlocked, so it is locked again.",
    }),
    fields: z.array(
      z.strictObject({
        name: z.string(),
        type: z.string(),
        editable: z.boolean(),
        reason: z.enum(COLUMN_REASONS).nullable().meta({
          description:
            "Why it stays as it is: not in the table any more, the feature id, part of the primary key, filled by PostgreSQL, referred to by another table, or not granted.",
        }),
      }),
    ),
    shape: z.strictObject({
      editable: z.boolean(),
      reason: z
        .enum([...COLUMN_REASONS, "mixed_shapes", "has_z", "has_m", "no_srid"])
        .nullable()
        .meta({
          description:
            "As for a field, or what the map editor can't keep: mixed or curved shapes, heights, measures, or a column without a coordinate system.",
        }),
    }),
    triggers: z
      .array(
        z.strictObject({
          name: z.string(),
          table: z.string(),
          function: z.string(),
          definition: z.string(),
          isNew: z.boolean().meta({ description: "It came, or changed, after the unlock." }),
        }),
      )
      .meta({ description: "The triggers that run when a feature is changed." }),
    sharedLogin: z.boolean().meta({
      description: "Karta's database login owns the table, so only this lock protects it.",
    }),
    grants: z
      .strictObject({ table: z.string(), columns: z.string() })
      .meta({ description: "What the database owner runs to allow changes, in SQL." }),
    teams: z
      .array(z.strictObject({ id: Uuid, name: z.string(), rows: z.boolean() }))
      .meta({ description: "Teams that can edit once it is unlocked; `rows`: within a row rule." }),
    unlockedAt: Timestamp.nullable(),
    unlockedBy: z.strictObject({ id: Uuid, name: z.string() }).nullable(),
    fingerprint: z.string().meta({ description: "Of these findings, for the unlock." }),
  }),
);

const Answer = z.strictObject({ editing: TableEditingSchema });
const layerErrors: ErrorDoc[] = [
  { status: 400, code: "not_registered", when: "The layer isn't a registered table." },
  { status: 404, code: "layer_not_found", when: "No such layer." },
];

export const tableEditingDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/layers/:id/editing",
    operationId: "getLayerEditing",
    tag: "Layers",
    summary: "See whether a registered table can be edited",
    description:
      "What the table allows, read from PostgreSQL's catalogs now: which fields can be changed and why the others can't, the triggers that would run, and what the database owner has to grant (D-192, D-193).",
    auth: "admin",
    stability: "internal",
    params: { id: "The layer's id." },
    responses: { 200: { description: "The state and the findings.", schema: Answer } },
    errors: layerErrors,
  },
  {
    method: "put",
    path: "/layers/:id/editing",
    operationId: "setLayerEditing",
    tag: "Layers",
    summary: "Allow or lock editing of a registered table",
    description:
      "Unlocked, people whose team has `write` on the layer can change its existing features, never add or delete any (D-192). The database owner must have granted `UPDATE` first. Locking works at once and keeps the teams' `write` for the next time.",
    auth: "admin",
    stability: "internal",
    params: { id: "The layer's id." },
    body: PutBody,
    responses: { 200: { description: "The state now.", schema: Answer } },
    errors: [
      { status: 400, code: "invalid_body", when: "The body's shape." },
      ...layerErrors,
      {
        status: 409,
        code: "table_busy",
        when: "Another program holds the table. Locking never waits for it.",
      },
      { status: 409, code: "cannot_unlock", when: "`problems` says what rules the table out." },
      {
        status: 409,
        code: "findings_changed",
        when: "The table, or the teams that could edit it, changed since the admin read the findings: another fingerprint.",
      },
    ],
  },
];
