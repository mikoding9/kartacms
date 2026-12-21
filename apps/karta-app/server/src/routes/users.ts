import { Hono } from "hono";
import { z } from "zod";
import { MIN_PASSWORD_LENGTH } from "../auth/auth.js";
import { type AuthEnv, adminOnly } from "../auth/guard.js";
import { ApiError, apiErrorResponse } from "../errors.js";
import { named, Timestamp, Uuid } from "../openapi/schemas.js";
import type { ErrorDoc, RouteDoc } from "../openapi/types.js";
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

// --- OpenAPI (D-109) -----------------------------------------------------------------

/** A user as the admin API returns it (`UserJson`). */
export const UserSchema = named(
  "User",
  "A user, with their role. Passwords are never returned.",
  z.strictObject({
    id: Uuid,
    name: z.string(),
    email: z.string(),
    roleId: Uuid,
    roleName: z.string(),
    isAdmin: z.boolean().meta({ description: "Whether the user's role is an admin role." }),
    status: z.enum(["active", "disabled"]).meta({
      description: "A disabled user cannot sign in, and their sessions have ended.",
    }),
    hasPassword: z.boolean().meta({ description: "The user has set a password." }),
    invitePending: z.boolean().meta({
      description: "There is an invite link that is unused and not expired.",
    }),
    createdAt: Timestamp,
  }),
);

/** The signed-in user (`CurrentUser`). */
export const MeSchema = named(
  "Me",
  "The signed-in user and their role.",
  z.strictObject({
    id: Uuid,
    email: z.string(),
    name: z.string(),
    roleId: Uuid,
    roleName: z.string(),
    isAdmin: z.boolean(),
  }),
);

/** An invite or reset link (`LinkJson`). */
const LinkSchema = z.strictObject({
  kind: z.enum(["invite", "reset"]).meta({
    description: "invite: the user has no password yet; reset: they have one.",
  }),
  url: z.string().meta({
    description:
      "The link to hand to the user: `/invite/<token>` or `/reset-password/<token>` on the app. Shown only in this answer.",
  }),
  expiresAt: Timestamp.meta({ description: "Seven days for an invite, one day for a reset." }),
});

const userNotFound: ErrorDoc = { status: 404, code: "user_not_found", when: "No such user." };
const cannotChangeSelf: ErrorDoc = {
  status: 409,
  code: "cannot_change_self",
  when: "An admin disables, deletes or changes the role of themselves.",
};
const lastAdmin: ErrorDoc = {
  status: 409,
  code: "last_admin",
  when: "The change would leave no active user with an admin role.",
};
const roleNotFound: ErrorDoc = {
  status: 422,
  code: "role_not_found",
  when: "No role with `roleId`.",
};
const invalidLink: ErrorDoc = {
  status: 404,
  code: "invalid_link",
  when: "The link is unknown, used or expired, or the user is disabled.",
};

/** OpenAPI descriptions of this file's routes (D-109); see src/openapi/types.ts. */
export const userDocs: RouteDoc[] = [
  {
    method: "get",
    path: "/me",
    operationId: "getMe",
    tag: "Account",
    summary: "The signed-in user",
    auth: "user",
    responses: {
      200: { description: "The user.", schema: z.strictObject({ user: MeSchema }) },
    },
  },
  {
    method: "patch",
    path: "/me",
    operationId: "updateMe",
    tag: "Account",
    summary: "Rename yourself",
    description:
      "Changes the signed-in user's name; nothing else can be changed here. The password changes through `POST /api/auth/change-password`.",
    auth: "user",
    body: MeBody,
    responses: {
      200: { description: "The user, renamed.", schema: z.strictObject({ user: MeSchema }) },
    },
  },
  {
    method: "get",
    path: "/invitations/:token",
    operationId: "getInvitation",
    tag: "Account",
    summary: "Read an invite or reset link",
    description:
      "What a link is for and whom, so the page can greet the user. Needs no session. Every link that cannot be used answers the same 404.",
    auth: "public",
    params: { token: "The token at the end of the link." },
    responses: {
      200: {
        description: "The link's purpose.",
        schema: z.strictObject({
          kind: z.enum(["invite", "reset"]),
          name: z.string(),
          email: z.string(),
          expiresAt: Timestamp,
        }),
      },
    },
    errors: [invalidLink],
  },
  {
    method: "post",
    path: "/invitations/:token",
    operationId: "acceptInvitation",
    tag: "Account",
    summary: "Set a password through a link",
    description:
      "Sets the user's password from an invite or reset link. A link works once. The user is signed out everywhere; they then sign in with the new password. Needs no session.",
    auth: "public",
    params: { token: "The token at the end of the link." },
    body: PasswordBody,
    responses: { 204: { description: "The password is set." } },
    errors: [invalidLink],
  },
  {
    method: "get",
    path: "/users",
    operationId: "listUsers",
    tag: "Users",
    summary: "List users",
    auth: "admin",
    responses: {
      200: {
        description: "Every user, by name.",
        schema: z.strictObject({ users: z.array(UserSchema) }),
      },
    },
  },
  {
    method: "post",
    path: "/users",
    operationId: "createUser",
    tag: "Users",
    summary: "Add a user",
    description:
      "Adds an active user with no password, and makes an invite link, valid for seven days, to hand over. There is no email: the admin passes the link on. The email is stored in lower case.",
    auth: "admin",
    body: CreateBody,
    responses: {
      201: {
        description: "The user and their invite link.",
        schema: z.strictObject({ user: UserSchema, link: LinkSchema }),
      },
    },
    errors: [
      roleNotFound,
      { status: 409, code: "email_taken", when: "Another user has this email." },
    ],
  },
  {
    method: "patch",
    path: "/users/:id",
    operationId: "updateUser",
    tag: "Users",
    summary: "Change a user",
    description:
      "Renames a user, changes their role, or disables or enables them. Disabling ends the user's sessions at once. Personal API keys follow the user's role and status.",
    auth: "admin",
    params: { id: "The user's id." },
    body: PatchBody,
    responses: {
      200: { description: "The user.", schema: z.strictObject({ user: UserSchema }) },
    },
    errors: [roleNotFound, userNotFound, cannotChangeSelf, lastAdmin],
  },
  {
    method: "post",
    path: "/users/:id/link",
    operationId: "createUserLink",
    tag: "Users",
    summary: "Make an invite or reset link",
    description:
      "An invite link (seven days) for a user without a password, a reset link (one day) for one with a password. The user's earlier unused links stop working.",
    auth: "admin",
    params: { id: "The user's id." },
    responses: {
      200: { description: "The link.", schema: z.strictObject({ link: LinkSchema }) },
    },
    errors: [
      userNotFound,
      { status: 409, code: "user_disabled", when: "The user is disabled; enable them first." },
    ],
  },
  {
    method: "delete",
    path: "/users/:id",
    operationId: "deleteUser",
    tag: "Users",
    summary: "Delete a user",
    description:
      "Deletes the user, their sessions and links. Their maps and API keys stay, with no user.",
    auth: "admin",
    params: { id: "The user's id." },
    responses: { 204: { description: "Deleted." } },
    errors: [userNotFound, cannotChangeSelf, lastAdmin],
  },
];
