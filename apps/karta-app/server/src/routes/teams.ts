import { Hono } from "hono";
import { z } from "zod";
import { type AuthEnv, adminOnly } from "../auth/guard.js";
import { ApiError, apiErrorResponse } from "../errors.js";
import { named, Timestamp, Uuid } from "../openapi/schemas.js";
import type { ErrorDoc, RouteDoc } from "../openapi/types.js";
import { MAX_ROLE_NAME, type RoleService } from "../roles/service.js";

const name = z.string().trim().min(1).max(MAX_ROLE_NAME);

const CreateBody = z.strictObject({ name, isAdmin: z.boolean().optional() });

/** The admin flag is fixed at creation (D-083): a body naming it is refused. */
const PatchBody = z.strictObject({ name });

async function parse<T>(schema: z.ZodType<T>, c: { req: { json(): Promise<unknown> } }) {
  const parsed = schema.safeParse(await c.req.json().catch(() => undefined));
  if (!parsed.success) throw new ApiError(400, "invalid_body", z.prettifyError(parsed.error));
  return parsed.data;
}

/** Roles (D-083), admin only, reads included. */
export function roleRoutes(roles: RoleService): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);
  routes.use("/roles", adminOnly);
  routes.use("/roles/*", adminOnly);

  routes.get("/roles", async (c) => c.json({ roles: await roles.list() }));

  routes.post("/roles", async (c) => {
    const body = await parse(CreateBody, c);
    return c.json({ role: await roles.create(body) }, 201);
  });

  routes.patch("/roles/:id", async (c) => {
    const body = await parse(PatchBody, c);
    return c.json({ role: await roles.rename(c.req.param("id"), body.name) });
  });

  routes.delete("/roles/:id", async (c) => {
    await roles.remove(c.req.param("id"));
    return c.body(null, 204);
  });

  routes.get("/roles/:id/permissions", async (c) =>
    c.json({ permissions: await roles.permissions(c.req.param("id")) }),
  );

  return routes;
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

/** A role as the API returns it (`RoleJson`). */
export const RoleSchema = named(
  "Role",
  "A role. Every user has one; layer permissions and row rules are given to roles.",
  z.strictObject({
    id: Uuid,
    name: z.string(),
    isAdmin: z.boolean().meta({ description: "An admin role. Fixed when the role is made." }),
    userCount: z.number().int().meta({ description: "Users with this role." }),
    permissionCount: z.number().int().meta({ description: "Layers the role may read." }),
    createdAt: Timestamp,
  }),
);

/** One layer a role reads (`PermissionJson`). */
const RolePermissionSchema = z.strictObject({
  id: Uuid,
  roleId: Uuid,
  roleName: z.string(),
  layerId: Uuid,
  layerSlug: z.string(),
  layerTitle: z.string(),
  action: z.literal("read"),
  rowFilter: z.record(z.string(), z.unknown()).nullable().meta({
    description:
      "The row rule (`row_rule.schema.json` in the schemas package), or null for the whole layer.",
  }),
  export: z.boolean().meta({
    description: "The role may also export the layer, with the same row rule.",
  }),
  write: z.boolean().meta({
    description: "The role may also edit the layer's features, within the same row rule.",
  }),
  rowFilterText: z.string().nullable().meta({ description: "The row rule in plain words." }),
  ruleFits: z.boolean().meta({
    description:
      "False when the row rule no longer fits the layer's columns (D-132): the role is denied the layer until the rule is fixed or a refresh removes it.",
  }),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});

const roleNotFound: ErrorDoc = { status: 404, code: "role_not_found", when: "No such role." };
const nameTaken: ErrorDoc = {
  status: 409,
  code: "role_name_taken",
  when: "Another role has this name, regardless of case.",
};

/** OpenAPI descriptions of this file's routes (D-109); see src/openapi/types.ts. */
export const roleDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/roles",
    operationId: "listRoles",
    tag: "Roles",
    summary: "List roles",
    auth: "admin",
    responses: {
      200: {
        description: "Every role: admin roles first, then by name.",
        schema: z.strictObject({ roles: z.array(RoleSchema) }),
      },
    },
  },
  {
    method: "post",
    path: "/roles",
    operationId: "createRole",
    tag: "Roles",
    summary: "Make a role",
    description:
      "`isAdmin` is fixed at creation and defaults to false. A new role reads no layers until it is given permissions on them.",
    auth: "admin",
    body: CreateBody,
    responses: {
      201: { description: "The role.", schema: z.strictObject({ role: RoleSchema }) },
    },
    errors: [nameTaken],
  },
  {
    method: "patch",
    path: "/roles/:id",
    operationId: "renameRole",
    tag: "Roles",
    summary: "Rename a role",
    description: "Only the name can change: a body naming `isAdmin` is refused.",
    auth: "admin",
    params: { id: "The role's id." },
    body: PatchBody,
    responses: {
      200: { description: "The role.", schema: z.strictObject({ role: RoleSchema }) },
    },
    errors: [roleNotFound, nameTaken],
  },
  {
    method: "delete",
    path: "/roles/:id",
    operationId: "deleteRole",
    tag: "Roles",
    summary: "Delete a role",
    description: "Only while no user has it. Its layer permissions go with it.",
    auth: "admin",
    params: { id: "The role's id." },
    responses: { 204: { description: "Deleted." } },
    errors: [
      roleNotFound,
      { status: 409, code: "role_in_use", when: "Users still have this role." },
    ],
  },
  {
    method: "get",
    path: "/roles/:id/permissions",
    operationId: "listRolePermissions",
    tag: "Roles",
    summary: "List a role's layer permissions",
    description:
      "The layers the role reads, with their row rules. Permissions are set per layer, on the layer's routes.",
    auth: "admin",
    params: { id: "The role's id." },
    responses: {
      200: {
        description: "The permissions, by layer title.",
        schema: z.strictObject({ permissions: z.array(RolePermissionSchema) }),
      },
    },
    errors: [roleNotFound],
  },
];
