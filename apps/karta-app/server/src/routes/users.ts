import { Hono } from "hono";
import { z } from "zod";
import { MIN_PASSWORD_LENGTH } from "../auth/auth.js";
import { type AuthEnv, adminOnly } from "../auth/guard.js";
import { ApiError, apiErrorResponse } from "../errors.js";
import type { RouteDoc } from "../openapi/types.js";
import type { UserService } from "../users/service.js";

export const MAX_USER_NAME = 100;
export const MAX_PASSWORD_LENGTH = 128;

const name = z.string().trim().min(1).max(MAX_USER_NAME);
const id = z.string().min(1).max(100);

const CreateBody = z.strictObject({
  name,
  email: z.string().trim().toLowerCase().pipe(z.email()),
  roleId: id,
});

const PatchBody = z.strictObject({
  name: name.optional(),
  roleId: id.optional(),
  status: z.enum(["active", "disabled"]).optional(),
});

const MeBody = z.strictObject({ name });

const PasswordBody = z.strictObject({
  password: z.string().min(MIN_PASSWORD_LENGTH).max(MAX_PASSWORD_LENGTH),
});

async function parse<T>(schema: z.ZodType<T>, c: { req: { json(): Promise<unknown> } }) {
  const parsed = schema.safeParse(await c.req.json().catch(() => undefined));
  if (!parsed.success) throw new ApiError(400, "invalid_body", z.prettifyError(parsed.error));
  return parsed.data;
}

/** Users (D-082), admin only, reads included. */
export function userRoutes(users: UserService): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);
  routes.use("/users", adminOnly);
  routes.use("/users/*", adminOnly);

  routes.get("/users", async (c) => c.json({ users: await users.list() }));

  routes.post("/users", async (c) => {
    const body = await parse(CreateBody, c);
    return c.json(await users.create(body, c.var.user.id), 201);
  });

  routes.patch("/users/:id", async (c) => {
    const body = await parse(PatchBody, c);
    return c.json({ user: await users.update(c.req.param("id"), body, c.var.user.id) });
  });

  routes.post("/users/:id/link", async (c) =>
    c.json({ link: await users.createLink(c.req.param("id"), c.var.user.id) }),
  );

  routes.delete("/users/:id", async (c) => {
    await users.remove(c.req.param("id"), c.var.user.id);
    return c.body(null, 204);
  });

  return routes;
}

/** The signed-in user's own account (D-082). The password changes through better-auth. */
export function meRoutes(users: UserService): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);

  routes.get("/me", (c) => c.json({ user: c.var.user }));

  routes.patch("/me", async (c) => {
    const body = await parse(MeBody, c);
    await users.rename(c.var.user.id, body.name);
    return c.json({ user: { ...c.var.user, name: body.name } });
  });

  return routes;
}

/**
 * Invite and reset links (D-082): open routes, with no session. Every link
 * that cannot be used answers the same 404 invalid_link.
 */
export function invitationRoutes(users: UserService): Hono {
  const routes = new Hono();
  routes.onError(apiErrorResponse);

  routes.get("/invitations/:token", async (c) =>
    c.json(await users.invitation(c.req.param("token"))),
  );

  routes.post("/invitations/:token", async (c) => {
    const body = await parse(PasswordBody, c);
    await users.acceptInvitation(c.req.param("token"), body.password);
    return c.body(null, 204);
  });

  return routes;
}

/** OpenAPI descriptions of this file's routes (D-109); see src/openapi/types.ts. */
export const userDocs: RouteDoc[] = [];
