import { Hono } from "hono";
import { z } from "zod";
import { AUDIT_SORTS, type AuditService } from "../audit/service.js";
import { type AuthEnv, adminOnly } from "../auth/guard.js";
import { apiErrorResponse } from "../errors.js";
import { named, Timestamp, Uuid } from "../openapi/schemas.js";
import type { RouteDoc } from "../openapi/types.js";
import { Limit, Offset, parseListQuery, Search, sortParam, Total } from "./list-query.js";

/** One word, or several separated by commas: actions and entity types are open lists. */
const words = (what: string) =>
  z
    .string()
    .transform((text) =>
      text
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean),
    )
    .pipe(
      z
        .array(
          z
            .string()
            .max(64)
            .regex(/^[a-z][a-z_]*$/),
        )
        .min(1),
    )
    .meta({
      description: `Only ${what}: one value in snake_case, or several separated by commas.`,
    });

const ListQuery = z.strictObject({
  action: words("events with this action, e.g. `create`, `delete`, `sign_in`").optional(),
  entityType: words("events about this kind of thing, e.g. `layer`, `map`, `user`").optional(),
  actor: z
    .string()
    .transform((text) =>
      text
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.uuid()).min(1))
    .meta({ description: "Only events by this user id, or several separated by commas." })
    .optional(),
  from: z.iso
    .datetime({ offset: true })
    .meta({ description: "Only events at or after this time." })
    .optional(),
  to: z.iso
    .datetime({ offset: true })
    .meta({ description: "Only events before this time." })
    .optional(),
  q: Search("the title, the actor's email and the route").optional(),
  sort: sortParam(AUDIT_SORTS, "-at").optional(),
  limit: Limit.optional(),
  offset: Offset.optional(),
});

/** The audit log (D-145), admins only. */
export function auditRoutes(audit: AuditService | undefined): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);
  routes.use("/audit", adminOnly);

  routes.get("/audit", async (c) => {
    if (!audit) return c.json({ events: [], total: 0 });
    const parsed = parseListQuery(c, ListQuery);
    if ("response" in parsed) return parsed.response;
    const { from, to, ...rest } = parsed.data;
    return c.json(
      await audit.list({
        ...rest,
        from: from ? new Date(from) : undefined,
        to: to ? new Date(to) : undefined,
      }),
    );
  });

  return routes;
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

export const AuditEventSchema = named(
  "AuditEvent",
  "One change made through the admin API, a sign-in (D-145), or a password that someone set or changed (D-223).",
  z.strictObject({
    id: Uuid,
    at: Timestamp,
    actor: z
      .strictObject({
        id: Uuid.nullable().meta({ description: "Null once the user is deleted." }),
        label: z
          .string()
          .nullable()
          .meta({ description: "The actor's email at the time of the change." }),
      })
      .nullable(),
    key: z.strictObject({ name: z.string(), prefix: z.string() }).nullable().meta({
      description:
        "The API key the change was made with, by its name and prefix then (D-173); kept when the key is gone. Null for a session.",
    }),
    action: z.string().meta({
      description:
        "`create`, `update`, `delete`, `sign_in`, `set_password` (through an invite or reset link), `change_password`, or the action a route names, such as `refresh`, `publish`, `cancel` or `set_default`.",
    }),
    entityType: z.string().meta({
      description:
        "The kind of thing changed: `layer`, `map`, `style`, `user`, `team` (`role` before 0.4.0), `api_key`, `upload`, `export`, `job`, `basemap`, `font`, `sprite_set`, `icon`, `feature`, `field`, `permission`, `map_access`, `settings`.",
    }),
    entityId: z.string().nullable(),
    title: z
      .string()
      .nullable()
      .meta({ description: "The thing's title or name when the change was made, if known." }),
    method: z.string(),
    route: z.string().meta({ description: "The route pattern, e.g. `/api/layers/:id`." }),
    status: z.number().int().meta({ description: "The HTTP status of the answer." }),
    details: z.record(z.string(), z.unknown()).nullable().meta({
      description: "More about the change, such as `parent`: the layer a style belongs to.",
    }),
  }),
);

/** OpenAPI descriptions of this file's routes (D-109); see src/openapi/types.ts. */
export const auditDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/audit",
    operationId: "listAuditEvents",
    tag: "Audit log",
    summary: "List audit events",
    description:
      "Who changed what through the admin API, sign-ins (D-145), and passwords set or changed (D-223). One page, newest first by default (D-143). Events older than the retention period (`KARTA_AUDIT_RETENTION_DAYS`) are deleted. Empty parameters count as absent.",
    auth: "admin",
    stability: "stable",
    query: ListQuery,
    responses: {
      200: {
        description: "The page of events, and how many match.",
        schema: z.strictObject({ events: z.array(AuditEventSchema), total: Total }),
      },
    },
  },
];
