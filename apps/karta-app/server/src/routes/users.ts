import { Hono } from "hono";
import { z } from "zod";
import type { AuditService } from "../audit/service.js";
import { MIN_PASSWORD_LENGTH } from "../auth/auth.js";
import { type AuthEnv, adminOnly, type CurrentUser } from "../auth/guard.js";
import { type Ability, abilitiesOf, MAX_TEAMS_PER_USER, USER_ROLES } from "../auth/roles.js";
import type { SettingsService } from "../catalogue/settings.js";
import { ApiError, apiErrorResponse } from "../errors.js";
import { type ClientAddress, connectionAddress } from "../net/client-address.js";
import { type RateLimits, rateLimited } from "../net/rate-limit.js";
import { named, Person, Timestamp, Uuid } from "../openapi/schemas.js";
import type { ErrorDoc, RouteDoc } from "../openapi/types.js";
import { reason } from "../reason.js";
import type { DeletedJson, PersonDataService } from "../users/deletion.js";
import type { UserService } from "../users/service.js";

export const MAX_USER_NAME = 100;
export const MAX_PASSWORD_LENGTH = 128;

const name = z.string().trim().min(1).max(MAX_USER_NAME);
const role = z.enum(USER_ROLES);
// The limit on teams is the service's check (too_many_teams), as is each id.
const teamIds = z.array(z.string().min(1).max(100)).max(1000);

const CreateBody = z.strictObject({
  name,
  email: z.string().trim().toLowerCase().pipe(z.email()),
  role,
  teamIds: teamIds.optional(),
});

const PatchBody = z.strictObject({
  name: name.optional(),
  role: role.optional(),
  teamIds: teamIds.optional(),
  status: z.enum(["active", "disabled"]).optional(),
  turnOffWebhooks: z.boolean().optional().meta({
    description:
      "`true`: also turn off the webhooks this person set up (D-224), together with the change or not at all. Only when they are no active admin after it. Otherwise the webhooks go on.",
  }),
});

const MeBody = z.strictObject({ name });

const PasswordBody = z.strictObject({
  password: z.string().min(MIN_PASSWORD_LENGTH).max(MAX_PASSWORD_LENGTH),
});

const ResetRequestBody = z.strictObject({
  email: z.string().trim().toLowerCase().max(320).pipe(z.email()),
});

async function parse<T>(schema: z.ZodType<T>, c: { req: { json(): Promise<unknown> } }) {
  const parsed = schema.safeParse(await c.req.json().catch(() => undefined));
  if (!parsed.success) throw new ApiError(400, "invalid_body", z.prettifyError(parsed.error));
  return parsed.data;
}

const DataQuery = z.strictObject({
  data: z.literal("true").optional().meta({
    description:
      "`true`: also delete the data that is the person's alone (D-197). Needs `fingerprint`.",
  }),
  fingerprint: z.string().min(1).max(100).optional().meta({
    description:
      "`fingerprint` of `GET /api/users/{id}/data`: what you looked at before you decided.",
  }),
  othersMaps: z.literal("true").optional().meta({
    description: "`true`: other people's maps may lose layers (`otherMaps`).",
  }),
  continue: z.literal("true").optional().meta({
    description:
      "`true`: only go on with a deletion that has begun. Send it with each repeat, so that a repeat never begins again what an admin has ended.",
  }),
  turnOffWebhooks: z.literal("true").optional().meta({
    description:
      "`true`: also turn off the webhooks this person set up (D-224). Otherwise they go on. Works without `data` too; with it, they are turned off as the account is disabled.",
  }),
});

/** Users (D-082), admin only, reads included. */
export function userRoutes(users: UserService, personData?: PersonDataService): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);
  routes.use("/users", adminOnly);
  routes.use("/users/*", adminOnly);

  routes.get("/users", async (c) =>
    c.json({ users: await users.list(), limit: users.storageLimit() }),
  );

  routes.post("/users", async (c) => {
    const body = await parse(CreateBody, c);
    const created = await users.create(body, c.var.user.id);
    const { role, teams } = created.user;
    c.set("audit", { details: { role, ...(teams.length > 0 ? { teams } : {}) } });
    return c.json(created, 201);
  });

  routes.patch("/users/:id", async (c) => {
    const { turnOffWebhooks, ...body } = await parse(PatchBody, c);
    const { user, changes } = await users.update(
      c.req.param("id"),
      body,
      c.var.user.id,
      turnOffWebhooks ? c.var.user : undefined,
    );
    c.set("audit", { details: { ...changes } });
    return c.json({ user });
  });

  routes.post("/users/:id/link", async (c) =>
    c.json(await users.createLink(c.req.param("id"), c.var.user.id)),
  );

  const data = () => {
    if (!personData) throw new ApiError(503, "unavailable", "People's data isn't served here.");
    return personData;
  };

  // What `DELETE` with `data=true` would delete (D-197).
  routes.get("/users/:id/data", async (c) => c.json({ data: await data().get(c.req.param("id")) }));

  routes.delete("/users/:id", async (c) => {
    // Strict: a misspelt parameter must not delete something else than was meant.
    const query = DataQuery.safeParse(c.req.query());
    if (!query.success) {
      throw new ApiError(400, "invalid_query", z.prettifyError(query.error));
    }
    const { data: withData, fingerprint, othersMaps, continue: goOn } = query.data;
    const turnOffWebhooks = query.data.turnOffWebhooks === "true";
    if (!withData) {
      if ([fingerprint, othersMaps, goOn].some((value) => value !== undefined)) {
        throw new ApiError(
          400,
          "invalid_query",
          "`fingerprint`, `othersMaps` and `continue` need `data=true`.",
        );
      }
      await users.remove(
        c.req.param("id"),
        c.var.user.id,
        turnOffWebhooks ? c.var.user : undefined,
      );
      const deleted: DeletedJson = { layers: 0, maps: 0, files: 0, fileBytes: 0 };
      return c.json({ status: "deleted", deleted });
    }
    if (fingerprint === undefined) {
      throw new ApiError(400, "invalid_query", "Deleting with the data needs `fingerprint`.");
    }
    // It writes its own entries, each with what it deletes.
    c.set("audit", false);
    const result = await data().remove(
      c.req.param("id"),
      { fingerprint, othersMaps: othersMaps === "true", goOn: goOn === "true", turnOffWebhooks },
      c.var.user,
    );
    return c.json(result, result.status === "deleted" ? 200 : 202);
  });

  return routes;
}

/** The signed-in user as `/api/me` shows them (D-165): the panel asks for abilities. */
function meJson({ isAdmin: _, key, ...user }: CurrentUser, listsAll: boolean) {
  return {
    ...user,
    mustChangePassword: user.mustChangePassword === true,
    abilities: abilitiesOf(user.role),
    listsAll,
    key: key
      ? { name: key.name, prefix: key.prefix, access: key.access, expiresAt: key.expiresAt }
      : null,
  };
}

/** The signed-in user's own account (D-082). The password changes through better-auth. */
export function meRoutes(
  users: UserService,
  settings?: Pick<SettingsService, "catalogue"> | undefined,
): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();
  routes.onError(apiErrorResponse);

  /** Kept in memory by the settings service. */
  const listsAll = async () => (await settings?.catalogue())?.listAll === true;

  routes.get("/me", async (c) => c.json({ user: meJson(c.var.user, await listsAll()) }));

  routes.get("/me/storage", async (c) => c.json(await users.storage(c.var.user)));

  routes.patch("/me", async (c) => {
    const body = await parse(MeBody, c);
    await users.rename(c.var.user.id, body.name);
    return c.json({ user: meJson({ ...c.var.user, name: body.name }, await listsAll()) });
  });

  return routes;
}

/**
 * Invite and reset links (D-082): open routes, with no session. Every link
 * that cannot be used answers the same 404 invalid_link.
 */
export function invitationRoutes(
  users: UserService,
  options: Pick<PasswordResetOptions, "limits" | "clientAddress" | "log"> & {
    /** The trail starts behind the guard, so these are recorded here (D-223). */
    audit?: Pick<AuditService, "recordPassword"> | undefined;
  } = {},
): Hono {
  const routes = new Hono();
  routes.onError(apiErrorResponse);
  const addressOf = options.clientAddress ?? connectionAddress;
  const log = options.log ?? ((message: string) => console.error(`[karta-app] ${message}`));

  routes.get("/invitations/:token", async (c) =>
    c.json(await users.invitation(c.req.param("token"))),
  );

  routes.post("/invitations/:token", async (c) => {
    const decision = options.limits?.invitations.hit(addressOf(c));
    if (decision && !decision.ok) return rateLimited(c, decision.retryAfterSeconds);
    const token = c.req.param("token");
    // First the link: the answer for a bad one says nothing of the password.
    await users.invitation(token);
    const body = await parse(PasswordBody, c);
    const { userId, kind } = await users.acceptInvitation(token, body.password);
    // The route's pattern: a link is never written down.
    await options.audit
      ?.recordPassword(userId, "set_password", "/api/invitations/:token", kind)
      .catch((error: Error) => log(`audit: could not record a new password: ${error.message}`));
    return c.body(null, 204);
  });

  return routes;
}

export interface PasswordResetOptions {
  /** Email is on (D-120); off, the route answers 404 email_off. */
  email: boolean;
  /** D-121; without them nothing is limited (tests). */
  limits?: RateLimits | undefined;
  clientAddress?: ClientAddress | undefined;
  log?: ((message: string) => void) | undefined;
}

/** "ad***@example.org": enough to find a log line, not the address. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at < 0) return "***";
  return `${email.slice(0, Math.min(2, at))}***${email.slice(at)}`;
}

/**
 * Forgot password (D-120): an open route. The answer is the same 202 for any
 * address, and the work (a link, its email) happens after the answer, so
 * neither the body nor the timing says whether the address has an account.
 */
export function passwordResetRoutes(users: UserService, options: PasswordResetOptions): Hono {
  const routes = new Hono();
  routes.onError(apiErrorResponse);
  const addressOf = options.clientAddress ?? connectionAddress;
  const log = options.log ?? ((message: string) => console.error(`[karta-app] ${message}`));

  routes.post("/password-resets", async (c) => {
    if (!options.email) {
      throw new ApiError(404, "email_off", "Email is not set up on this server.");
    }
    const byAddress = options.limits?.resetsByAddress.hit(addressOf(c));
    if (byAddress && !byAddress.ok) return rateLimited(c, byAddress.retryAfterSeconds);
    const { email } = await parse(ResetRequestBody, c);
    // Over the per-email limit: the same answer, and nothing is sent.
    const byEmail = options.limits?.resetsByEmail.hit(email) ?? { ok: true };
    if (byEmail.ok) {
      setImmediate(() => {
        users.requestPasswordReset(email).then(
          (delivery) => {
            if (delivery?.status === "failed") {
              log(`Forgot password: the email to ${maskEmail(email)} failed: ${delivery.error}`);
            }
          },
          (error: unknown) => {
            log(`Forgot password for ${maskEmail(email)} failed: ${reason(error)}`);
          },
        );
      });
    }
    return c.json({ status: "accepted" as const }, 202);
  });

  return routes;
}

// --- OpenAPI (D-109) -----------------------------------------------------------------

const RoleField = z.enum(USER_ROLES).meta({
  description:
    "What the user may do (D-165). viewer: read and export what their teams allow; editor: also edit features; publisher: also upload and manage layers; admin: everything, everywhere.",
});

const TeamsField = z.array(z.strictObject({ id: Uuid, name: z.string() })).meta({
  description: "The user's teams, by name: which layers and maps they work with.",
});

const ABILITIES = ["administer", "edit_features", "manage_layers"] as const satisfies Ability[];

/** A user as the admin API returns it (`UserJson`). */
export const UserSchema = named(
  "User",
  "A user, with their role and teams. Passwords are never returned.",
  z.strictObject({
    id: Uuid,
    name: z.string(),
    email: z.string(),
    role: RoleField,
    teams: TeamsField,
    personalTeam: z.strictObject({ id: Uuid, name: z.string() }).nullable().meta({
      description: "The team made together with their account at their first sign-in (D-195).",
    }),
    status: z.enum(["active", "disabled"]).meta({
      description: "A disabled user cannot sign in, and their sessions have ended.",
    }),
    hasPassword: z.boolean().meta({ description: "The user has set a password." }),
    signsInWith: z.array(z.string()).meta({
      description:
        "How the user can sign in or has signed in: `password`, and `oidc`, `github` or `oauth2` for the sign-in provider (D-194). Empty until they first do.",
    }),
    deletionStarted: z.boolean().meta({
      description:
        "A deletion with their data has begun and is not finished (D-197). The account is disabled. Delete the user with `data=true` again to go on.",
    }),
    invitePending: z.boolean().meta({
      description: "There is an invite link that is unused and not expired.",
    }),
    storageUsed: z.number().int().meta({
      description:
        "Bytes that count for the user's storage limit (D-196): the files they uploaded and the photos and PDFs they added. Also counted for an admin, who has no limit.",
    }),
    createdAt: Timestamp,
  }),
);

/** The signed-in user (`meJson`). */
export const MeSchema = named(
  "Me",
  "The signed-in user, their role and their teams.",
  z.strictObject({
    id: Uuid,
    email: z.string(),
    name: z.string(),
    role: RoleField,
    abilities: z.array(z.enum(ABILITIES)).meta({
      description:
        "What the role lets the user do. administer: everything; edit_features: edit features where a team has `write`; manage_layers: upload and manage layers where a team may.",
    }),
    listsAll: z.boolean().meta({
      description:
        "The catalogue lists everything public, whatever `listed` says of a map or layer (D-208).",
    }),
    teams: TeamsField,
    mustChangePassword: z.boolean().meta({
      description:
        'The password they were given is temporary (D-259). Until they choose their own, every other route answers 403 `password_change_required`, to their API keys too. They choose it in the panel, or with `POST /api/auth/change-password` and the body `{currentPassword, newPassword}`; the same password again answers 400 `{code: "PASSWORD_UNCHANGED"}`.',
    }),
    key: z
      .strictObject({
        name: z.string(),
        prefix: z.string(),
        access: z.enum(["read", "write"]),
        expiresAt: Timestamp.nullable(),
      })
      .nullable()
      .meta({ description: "The API key the request was made with (D-172); null for a session." }),
  }),
);

const LayerName = z.strictObject({ id: Uuid, title: z.string() });

/** What goes with a person (`PersonDataJson`). */
const PersonDataSchema = named(
  "PersonData",
  "The data that is a person's alone (D-197): what `DELETE /api/users/{id}?data=true` deletes, and what of their personal team's stays.",
  z.strictObject({
    started: z.boolean().meta({
      description: "A deletion has begun and is not finished; this is what is left.",
    }),
    team: z.strictObject({ id: Uuid, name: z.string(), otherMembers: z.int() }).nullable().meta({
      description:
        "Their personal team (D-195) and how many other people are in it. It stays when the user is deleted without the data.",
    }),
    layers: z
      .array(
        z.strictObject({
          id: Uuid,
          slug: z.string(),
          title: z.string(),
          visibility: z.enum(["public", "private"]),
          sourceType: z.enum(["postgis_table", "upload", "remote"]),
          readers: z.array(z.string()).meta({ description: "Other teams that read it." }),
        }),
      )
      .meta({
        description:
          "Layers that their personal team manages and no other team does. The table of a registered layer (`postgis_table`) stays.",
      }),
    maps: z
      .array(
        z.strictObject({
          id: Uuid,
          slug: z.string(),
          title: z.string(),
          visibility: z.enum(["public", "private"]),
          keys: z.int().meta({ description: "Map keys that work now and stop working." }),
          teams: z.array(z.string()).meta({ description: "Other teams it is shared with." }),
        }),
      )
      .meta({ description: "Maps they own. Their public addresses stop working." }),
    files: z
      .array(
        z.strictObject({
          id: Uuid,
          filename: z.string(),
          size: z.int(),
          pending: z.boolean().meta({ description: "Still being sent." }),
        }),
      )
      .meta({ description: "Uploaded files of their personal team that nothing else uses." }),
    fileBytes: z.int(),
    attachments: z.strictObject({ count: z.int(), bytes: z.int() }).meta({
      description: "Photos and PDFs on the features of these layers.",
    }),
    loading: z.int().meta({
      description: "Jobs that are making new layers for the team; they are cancelled.",
    }),
    exports: z.int().meta({ description: "Their exports that can still be downloaded." }),
    keys: z.int().meta({ description: "Their personal API keys." }),
    stays: z
      .array(
        z.strictObject({
          id: Uuid,
          slug: z.string(),
          title: z.string(),
          reason: z.enum(["managed", "unmanaged"]),
          teams: z.array(z.string()),
        }),
      )
      .meta({
        description:
          "Layers of the personal team, or made from its files, that stay with their files. `managed`: the other teams in `teams` manage it; `unmanaged`: no team does.",
      }),
    otherMaps: z
      .array(
        z.strictObject({
          id: Uuid,
          slug: z.string(),
          title: z.string(),
          owner: Person.nullable(),
          layers: z.array(LayerName),
        }),
      )
      .meta({
        description: "Maps of other people, or of nobody, and the layers they would lose.",
      }),
    fingerprint: z.string().meta({ description: "Send it with the deletion." }),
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

/** What happened to the link's email (`Delivery`, D-120). */
const DeliverySchema = named(
  "Delivery",
  "Whether the link was emailed to the user (D-120). `null` when email is off on this server. A failed send leaves the link valid: copy it and send it yourself.",
  z
    .discriminatedUnion("status", [
      z.strictObject({ status: z.literal("sent"), to: z.string() }),
      z.strictObject({
        status: z.literal("failed"),
        to: z.string(),
        error: z.string().meta({
          description: 'A short reason, e.g. "Connection timed out" or the mail server\'s answer.',
        }),
      }),
    ])
    .nullable(),
);

const rateLimitedDoc: ErrorDoc = {
  status: 429,
  code: "rate_limited",
  when: "More than 10 requests in an hour from one address. `Retry-After` gives the seconds to wait.",
};

const userNotFound: ErrorDoc = { status: 404, code: "user_not_found", when: "No such user." };
const cannotChangeSelf: ErrorDoc = {
  status: 409,
  code: "cannot_change_self",
  when: "An admin disables, deletes or changes the role of themselves.",
};
const lastAdmin: ErrorDoc = {
  status: 409,
  code: "last_admin",
  when: "The change would leave no active admin.",
};
const stillAdmin: ErrorDoc = {
  status: 409,
  code: "still_admin",
  when: "`turnOffWebhooks` for someone who is still an active admin after the change. Nothing was changed.",
};
const teamErrors: ErrorDoc[] = [
  { status: 422, code: "team_not_found", when: "An id in `teamIds` names no team." },
  {
    status: 422,
    code: "too_many_teams",
    when: `More than ${MAX_TEAMS_PER_USER} teams in \`teamIds\`.`,
  },
];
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
    stability: "stable",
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
      "Changes the signed-in user's name; nothing else can be changed here. The password changes through `POST /api/auth/change-password`, which also ends your other sessions and revokes your keys that write (D-223).",
    auth: "user",
    stability: "stable",
    body: MeBody,
    responses: {
      200: { description: "The user, renamed.", schema: z.strictObject({ user: MeSchema }) },
    },
  },
  {
    method: "get",
    path: "/me/storage",
    operationId: "getMyStorage",
    tag: "Account",
    summary: "How much you store",
    description:
      "The files you uploaded and the photos and PDFs you added, in bytes, and the most you may store (D-196). Uploads under way count, and so do deleted photos and PDFs until they are removed for good. A file that a schedule fetched counts for the person who set the schedule. Tables and tiles made from the files don't count. `installation` is there only where the whole installation has a limit (D-263). A personal API key may read it, and gets the figures of the person it belongs to (D-264).",
    auth: "user",
    stability: "stable",
    responses: {
      200: {
        description: "What is used, and the limit.",
        schema: z.strictObject({
          used: z.number().int().meta({ description: "Bytes." }),
          unused: z.number().int().meta({
            description:
              "Bytes of `used` that are uploaded files no layer uses (D-258): `GET /api/uploads?unused=true` lists such files, and deleting them makes room. An earlier file of a layer whose data was replaced is not one of them.",
          }),
          unusedDays: z.number().int().nullable().meta({
            description:
              "After how many days a file that no layer uses is deleted (`KARTA_UNUSED_UPLOAD_DAYS`). `null`: such files are kept.",
          }),
          limit: z.number().int().nullable().meta({
            description:
              "Bytes. `null`: there is no limit, as for every admin. Set with `KARTA_USER_STORAGE_MAX_BYTES`.",
          }),
          installation: z
            .strictObject({
              used: z.number().int().meta({
                description:
                  "Bytes that everyone's files take together, counted as `used` above is, with the files of admins and of people who were deleted.",
              }),
              limit: z.number().int().meta({ description: "Bytes." }),
            })
            .optional()
            .meta({
              description:
                "What the whole installation stores and may store (D-263, `KARTA_STORAGE_MAX_BYTES`). It holds for everyone, admins too, beside `limit`: a file must fit in both. **Left out, not `null`, where the installation has no limit:** read a missing `installation` as no limit for the installation. So an installation without the setting answers as it did before the field came.",
            }),
        }),
      },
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
    stability: "stable",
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
      "Sets the user's password from an invite or reset link. A link works once. The user is signed out everywhere and their keys that write are revoked; they then sign in with the new password. Needs no session. A link that cannot be used answers 404, whatever the body.",
    auth: "public",
    stability: "stable",
    params: { token: "The token at the end of the link." },
    body: PasswordBody,
    responses: { 204: { description: "The password is set." } },
    errors: [
      invalidLink,
      {
        status: 400,
        code: "password_unchanged",
        when: "The user's password is temporary (D-259), and this is the same one. The link can still be used.",
      },
      {
        status: 429,
        code: "rate_limited",
        when: "More than 10 requests in a minute from one address. `Retry-After` gives the seconds to wait.",
      },
    ],
  },
  {
    method: "post",
    path: "/password-resets",
    operationId: "requestPasswordReset",
    tag: "Account",
    summary: "Forgot password",
    description:
      "Asks for a link to set a new password, sent by email. Needs no session. The answer is the same whether or not the address belongs to a user, and the email goes out after it. Only an active user gets one: a reset link (one day) if they have a password, otherwise an invite link (seven days); their earlier unused links stop working. At most three emails an hour go to one address; beyond that the answer is the same and nothing is sent.",
    auth: "public",
    stability: "stable",
    body: ResetRequestBody,
    bodyExamples: { "Forgot password": { email: "ada@example.org" } },
    responses: {
      202: {
        description: "Accepted. If an active user has this email, a link is on its way.",
        schema: z.strictObject({ status: z.literal("accepted") }),
      },
    },
    errors: [
      { status: 404, code: "email_off", when: "Email is not set up on this server." },
      rateLimitedDoc,
    ],
  },
  {
    method: "get",
    path: "/users",
    operationId: "listUsers",
    tag: "Users",
    summary: "List users",
    auth: "admin",
    stability: "stable",
    responses: {
      200: {
        description: "Every user, by name.",
        schema: z.strictObject({
          users: z.array(UserSchema),
          limit: z.number().int().nullable().meta({
            description:
              "The most each user may store, in bytes (D-196); `null` for no limit. Admins never have one.",
          }),
        }),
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
      "Adds an active user with no password, and makes an invite link, valid for seven days. With email on (D-120), the link is emailed to the user once it is stored; `delivery` says whether that worked. The link is always returned, so the admin can pass it on. The email is stored in lower case.",
    auth: "admin",
    stability: "stable",
    body: CreateBody,
    responses: {
      201: {
        description: "The user, their invite link and the email's delivery.",
        schema: z.strictObject({ user: UserSchema, link: LinkSchema, delivery: DeliverySchema }),
      },
    },
    errors: [
      ...teamErrors,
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
      "Renames a user, changes their role or teams, or disables or enables them. `teamIds` replaces the whole set. Disabling ends the user's sessions at once. Personal API keys follow the user's role, teams and status. The webhooks they set up go on, unless `turnOffWebhooks` is sent (D-224).",
    auth: "admin",
    stability: "stable",
    params: { id: "The user's id." },
    body: PatchBody,
    responses: {
      200: { description: "The user.", schema: z.strictObject({ user: UserSchema }) },
    },
    errors: [...teamErrors, userNotFound, cannotChangeSelf, lastAdmin, stillAdmin],
  },
  {
    method: "post",
    path: "/users/:id/link",
    operationId: "createUserLink",
    tag: "Users",
    summary: "Make an invite or reset link",
    description:
      "An invite link (seven days) for a user without a password, a reset link (one day) for one with a password. The user's earlier unused links stop working. With email on (D-120), the link is also emailed; `delivery` says whether that worked.",
    auth: "admin",
    stability: "stable",
    params: { id: "The user's id." },
    responses: {
      200: {
        description: "The link and the email's delivery.",
        schema: z.strictObject({ link: LinkSchema, delivery: DeliverySchema }),
      },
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
      "Deletes the user, their sessions and links. Their maps and API keys stay, with no user, and so does their personal team (D-195) with its layers. The webhooks they set up go on, unless `turnOffWebhooks=true` is sent (D-224).\n\nWith `data=true` (D-197), first read `GET /api/users/{id}/data` and send its `fingerprint`. This disables the account at once, then deletes what that answer lists, then the personal team and the user. Tables are dropped by a job, and published files go after their grace period. A request works for about 15 seconds: `202` says that there is more to do, and the same request with `continue=true` goes on. So it does after `deletion_stopped`, or a server that stopped. Enabling the user ends a deletion that has begun; what is gone stays gone.",
    auth: "admin",
    stability: "stable",
    params: { id: "The user's id." },
    query: DataQuery,
    responses: {
      200: {
        description:
          "Deleted. `deleted` says how much of the data, over all requests; zeros without `data=true`.",
        schema: z.strictObject({
          status: z.literal("deleted"),
          deleted: z.strictObject({
            layers: z.int(),
            maps: z.int(),
            files: z.int(),
            fileBytes: z.int(),
          }),
        }),
      },
      202: {
        description: "Not finished. Send the same request again, with `continue=true`.",
        schema: z.strictObject({
          status: z.literal("unfinished"),
          left: z.strictObject({ layers: z.int(), maps: z.int(), files: z.int() }),
        }),
      },
    },
    errors: [
      userNotFound,
      cannotChangeSelf,
      lastAdmin,
      {
        status: 409,
        code: "data_changed",
        when: "With `data`: something else would go than you were shown. `started` says whether the deletion has begun. Read the data again.",
      },
      {
        status: 409,
        code: "used_by_others",
        when: "With `data`: other people's maps, in `otherMaps`, use the layers, and `othersMaps` is missing. Nothing more was deleted.",
      },
      {
        status: 409,
        code: "deletion_ended",
        when: "With `data`: an admin enabled the user meanwhile, which ends the deletion. With `continue`, also when none has begun.",
      },
      {
        status: 503,
        code: "deletion_stopped",
        when: "With `data`: a step failed, named in `step`. The account is disabled. Send the same request again, with `continue=true`.",
      },
    ],
  },
  {
    method: "get",
    path: "/users/:id/data",
    operationId: "getUserData",
    tag: "Users",
    summary: "What goes with a user",
    description:
      "What is the user's alone, and would go with `DELETE /api/users/{id}?data=true` (D-197). Changes nothing.",
    auth: "admin",
    stability: "stable",
    params: { id: "The user's id." },
    responses: {
      200: { description: "The data.", schema: z.strictObject({ data: PersonDataSchema }) },
    },
    errors: [userNotFound],
  },
];
