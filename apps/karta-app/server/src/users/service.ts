/**
 * Users and their one-time links (D-082). Admins create users and hand over
 * an invite link; the user sets their own password on it. A reset link works
 * the same way. Only the hex SHA-256 of a link's token is stored.
 *
 * - The last active user with an admin role can never be disabled, demoted
 *   or deleted: the check runs after locking the active admins' rows, so two
 *   concurrent demotions cannot both pass.
 * - An admin cannot disable, delete or change the role of themselves.
 * - Every change notifies the catalog (entity `user`): personal keys carry
 *   their user's role and active flag (D-085).
 * - With a mailer (D-120), a new link is also emailed, after the transaction
 *   commits. A failed send never fails the request or undoes the link: the
 *   admin gets the link and the delivery's outcome.
 */
import { createHash, randomBytes } from "node:crypto";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { notifyCatalog } from "../catalog/notify.js";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";
import type { Mailer } from "../mail/mailer.js";
import { inviteMail, type MailContent, resetMail } from "../mail/templates.js";
import { pgError } from "../registry/layers.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export type UserStatus = "active" | "disabled";
export type LinkKind = "invite" | "reset";

export interface UserJson {
  id: string;
  name: string;
  email: string;
  roleId: string;
  roleName: string;
  isAdmin: boolean;
  status: UserStatus;
  /** There is a credential account. */
  hasPassword: boolean;
  /** There is an unused, unexpired invite link. */
  invitePending: boolean;
  createdAt: Date;
}

export interface LinkJson {
  kind: LinkKind;
  url: string;
  expiresAt: Date;
}

/** What happened to a link's email (D-120); null when email is off. */
export type Delivery =
  { status: "sent"; to: string } | { status: "failed"; to: string; error: string } | null;

export interface InvitationJson {
  kind: LinkKind;
  name: string;
  email: string;
  expiresAt: Date;
}

export interface NewUser {
  name: string;
  email: string;
  roleId: string;
}

export interface UserChanges {
  name?: string | undefined;
  roleId?: string | undefined;
  status?: UserStatus | undefined;
}

export interface UserService {
  list(): Promise<UserJson[]>;
  /** Active, with no password; answers the invite link to hand over, and its email's delivery. */
  create(
    input: NewUser,
    actorId: string,
  ): Promise<{ user: UserJson; link: LinkJson; delivery: Delivery }>;
  update(id: string, changes: UserChanges, actorId: string): Promise<UserJson>;
  /** A new invite or reset link; earlier unused links of the user stop working. */
  createLink(id: string, actorId: string): Promise<{ link: LinkJson; delivery: Delivery }>;
  /**
   * Forgot password (D-120): for an active user with this email, a link as
   * createLink makes it, with no actor, then its email. Nothing for an unknown
   * or disabled address. Throws only if the database fails; a failed send is
   * returned.
   */
  requestPasswordReset(email: string): Promise<Delivery>;
  remove(id: string, actorId: string): Promise<void>;
  /** The user's own name (PATCH /api/me). */
  rename(id: string, name: string): Promise<void>;
  /** What a link is for, if it can still be used; 404 invalid_link otherwise. */
  invitation(token: string): Promise<InvitationJson>;
  /** Sets the password once and signs the user out everywhere. */
  acceptInvitation(token: string, password: string): Promise<void>;
}

export interface UserServiceOptions {
  publicAppUrl: string;
  /** better-auth's hasher, as bootstrap uses it. */
  hashPassword: (password: string) => Promise<string>;
  /** Emails new links (D-120); without one, email is off and `delivery` is null. */
  mailer?: Mailer | null | undefined;
  now?: () => Date;
}

export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const RESET_TTL_MS = 24 * 60 * 60 * 1000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const notFound = (id: string) => new ApiError(404, "user_not_found", `No user with id ${id}.`);
const invalidLink = () =>
  new ApiError(404, "invalid_link", "This link is unknown, used or expired.");
const invalidRole = (id: string) => new ApiError(422, "role_not_found", `No role with id ${id}.`);
const lastAdmin = () =>
  new ApiError(409, "last_admin", "This would leave no active user with an admin role.");
const cannotChangeSelf = () =>
  new ApiError(
    409,
    "cannot_change_self",
    "You cannot disable, delete or change the role of yourself.",
  );

/** The stored form of a link's token: its hex SHA-256. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function createUserService(db: Db, options: UserServiceOptions): UserService {
  const now = options.now ?? (() => new Date());
  const appUrl = options.publicAppUrl.replace(/\/+$/, "");

  async function select(tx: Db | Tx, id?: string): Promise<UserJson[]> {
    const u = schema.users;
    const rows = await tx
      .select({
        id: u.id,
        name: u.name,
        email: u.email,
        roleId: u.roleId,
        roleName: schema.roles.name,
        isAdmin: schema.roles.isAdmin,
        status: u.status,
        hasPassword: sql<boolean>`exists (
          select 1 from ${schema.accounts}
          where ${schema.accounts.userId} = ${u.id}
            and ${schema.accounts.providerId} = 'credential'
        )`,
        invitePending: sql<boolean>`exists (
          select 1 from ${schema.invitations}
          where ${schema.invitations.userId} = ${u.id}
            and ${schema.invitations.kind} = 'invite'
            and ${schema.invitations.usedAt} is null
            and ${schema.invitations.expiresAt} > now()
        )`,
        createdAt: u.createdAt,
      })
      .from(u)
      .innerJoin(schema.roles, eq(schema.roles.id, u.roleId))
      .where(id === undefined ? undefined : eq(u.id, id))
      .orderBy(asc(u.name), asc(u.id));
    return rows;
  }

  async function one(tx: Db | Tx, id: string): Promise<UserJson> {
    const [user] = await select(tx, id);
    if (!user) throw notFound(id);
    return user;
  }

  /**
   * Locks the active admins' rows, in id order, then the target's row; every
   * change takes them in this order, so two changes cannot deadlock. A row
   * changed by a concurrent transaction is rechecked once that one commits.
   */
  async function lock(tx: Tx, id: string) {
    if (!UUID.test(id)) throw notFound(id);
    // An alias: Postgres wants `for update of` an unqualified name.
    const u = alias(schema.users, "u");
    const admins = await tx
      .select({ id: u.id })
      .from(u)
      .innerJoin(schema.roles, eq(schema.roles.id, u.roleId))
      .where(and(eq(schema.roles.isAdmin, true), eq(u.status, "active")))
      .orderBy(asc(u.id))
      .for("update", { of: u });
    const [target] = await tx
      .select({ id: u.id, roleId: u.roleId, status: u.status, isAdmin: schema.roles.isAdmin })
      .from(u)
      .innerJoin(schema.roles, eq(schema.roles.id, u.roleId))
      .where(eq(u.id, id))
      .for("update", { of: u });
    if (!target) throw notFound(id);
    return { target, otherAdmins: admins.filter((a) => a.id !== id).length };
  }

  async function roleOf(tx: Tx, roleId: string) {
    if (!UUID.test(roleId)) throw invalidRole(roleId);
    const [role] = await tx
      .select({ id: schema.roles.id, isAdmin: schema.roles.isAdmin })
      .from(schema.roles)
      .where(eq(schema.roles.id, roleId));
    if (!role) throw invalidRole(roleId);
    return role;
  }

  /** Inserts a link for the user, after deleting their earlier unused ones. */
  async function insertLink(
    tx: Tx,
    userId: string,
    kind: LinkKind,
    createdBy: string | null,
  ): Promise<LinkJson> {
    await tx
      .delete(schema.invitations)
      .where(and(eq(schema.invitations.userId, userId), isNull(schema.invitations.usedAt)));
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(
      now().getTime() + (kind === "invite" ? INVITE_TTL_MS : RESET_TTL_MS),
    );
    await tx.insert(schema.invitations).values({
      userId,
      kind,
      tokenHash: hashToken(token),
      expiresAt,
      createdBy,
    });
    const path = kind === "invite" ? "invite" : "reset-password";
    return { kind, url: `${appUrl}/${path}/${token}`, expiresAt };
  }

  async function nameAndEmail(tx: Tx, id: string) {
    const [row] = await tx
      .select({ name: schema.users.name, email: schema.users.email })
      .from(schema.users)
      .where(eq(schema.users.id, id));
    if (!row) throw notFound(id);
    return row;
  }

  /** The admin's name, for the invite's "who invited you". */
  async function nameOf(tx: Tx, id: string): Promise<string | undefined> {
    const [row] = await tx
      .select({ name: schema.users.name })
      .from(schema.users)
      .where(eq(schema.users.id, id));
    return row?.name;
  }

  /** Whether the user has a credential account: a reset link, else an invite. */
  async function linkKindOf(tx: Tx, id: string): Promise<LinkKind> {
    const [credential] = await tx
      .select({ id: schema.accounts.id })
      .from(schema.accounts)
      .where(and(eq(schema.accounts.userId, id), eq(schema.accounts.providerId, "credential")))
      .limit(1);
    return credential ? "reset" : "invite";
  }

  function contentOf(link: LinkJson, invitedBy: string | undefined): MailContent {
    return link.kind === "invite"
      ? inviteMail({ invitedBy, url: link.url, expiresAt: link.expiresAt })
      : resetMail({ url: link.url, expiresAt: link.expiresAt });
  }

  /** Sends a link's email, after the commit; the outcome, never a throw. */
  async function deliver(to: string, content: MailContent): Promise<Delivery> {
    const mailer = options.mailer;
    if (!mailer) return null;
    try {
      await mailer.send({ to, ...content });
      return { status: "sent", to };
    } catch (e) {
      const error = e instanceof Error && e.message ? e.message : "Sending failed";
      return { status: "failed", to, error };
    }
  }

  return {
    list: () => select(db),

    async create(input, actorId) {
      const email = input.email.trim().toLowerCase();
      try {
        const created = await db.transaction(async (tx) => {
          await roleOf(tx, input.roleId);
          const [taken] = await tx
            .select({ id: schema.users.id })
            .from(schema.users)
            .where(sql`lower(${schema.users.email}) = ${email}`);
          if (taken) throw new ApiError(409, "email_taken", `A user with ${email} exists.`);
          // As bootstrap does: a direct insert, here with no credential account.
          const [row] = await tx
            .insert(schema.users)
            .values({ name: input.name, email, roleId: input.roleId, status: "active" })
            .returning({ id: schema.users.id });
          if (!row) throw new Error("Inserting the user returned no row.");
          const link = await insertLink(tx, row.id, "invite", actorId);
          await notifyCatalog(tx, { entity: "user", id: row.id, action: "insert" });
          const user = await one(tx, row.id);
          const mail = options.mailer ? contentOf(link, await nameOf(tx, actorId)) : undefined;
          return { user, link, mail };
        });
        const { user, link, mail } = created;
        const delivery = mail ? await deliver(user.email, mail) : null;
        return { user, link, delivery };
      } catch (e) {
        const err = pgError(e);
        if (err?.code === "23505" && err.constraint === "users_email_key") {
          throw new ApiError(409, "email_taken", `A user with ${email} exists.`);
        }
        throw e;
      }
    },

    update(id, changes, actorId) {
      return db.transaction(async (tx) => {
        const { target, otherAdmins } = await lock(tx, id);
        const role = changes.roleId === undefined ? undefined : await roleOf(tx, changes.roleId);
        const roleChanges = role !== undefined && role.id !== target.roleId;
        const disables = changes.status === "disabled" && target.status !== "disabled";
        if (id === actorId && (roleChanges || disables)) throw cannotChangeSelf();
        const activeAdmin = target.status === "active" && target.isAdmin;
        const activeAdminAfter =
          (changes.status ?? target.status) === "active" && (role?.isAdmin ?? target.isAdmin);
        if (activeAdmin && !activeAdminAfter && otherAdmins === 0) throw lastAdmin();

        await tx
          .update(schema.users)
          .set({
            ...(changes.name !== undefined ? { name: changes.name } : {}),
            ...(role !== undefined ? { roleId: role.id } : {}),
            ...(changes.status !== undefined ? { status: changes.status } : {}),
            updatedAt: new Date(),
          })
          .where(eq(schema.users.id, id));
        // Disabling ends the user's sessions at once (D-082).
        if (disables) await tx.delete(schema.sessions).where(eq(schema.sessions.userId, id));
        await notifyCatalog(tx, { entity: "user", id, action: "update" });
        return one(tx, id);
      });
    },

    async createLink(id, actorId) {
      const { link, email, mail } = await db.transaction(async (tx) => {
        const { target } = await lock(tx, id);
        if (target.status !== "active") {
          throw new ApiError(409, "user_disabled", "Enable the user before making a link.");
        }
        const link = await insertLink(tx, id, await linkKindOf(tx, id), actorId);
        const email = (await nameAndEmail(tx, id)).email;
        const mail = options.mailer ? contentOf(link, await nameOf(tx, actorId)) : undefined;
        return { link, email, mail };
      });
      const delivery = mail ? await deliver(email, mail) : null;
      return { link, delivery };
    },

    async requestPasswordReset(email) {
      // Without email nobody could receive the link: make none.
      if (!options.mailer) return null;
      const address = email.trim().toLowerCase();
      const made = await db.transaction(async (tx) => {
        const [user] = await tx
          .select({ id: schema.users.id })
          .from(schema.users)
          .where(
            and(sql`lower(${schema.users.email}) = ${address}`, eq(schema.users.status, "active")),
          );
        if (!user) return undefined;
        // The same locks and checks as createLink; the status is read again under the lock.
        const { target } = await lock(tx, user.id);
        if (target.status !== "active") return undefined;
        // No actor: the user asked for it themselves.
        const link = await insertLink(tx, user.id, await linkKindOf(tx, user.id), null);
        return { link, email: (await nameAndEmail(tx, user.id)).email };
      });
      if (!made) return null;
      return deliver(made.email, contentOf(made.link, undefined));
    },

    async remove(id, actorId) {
      await db.transaction(async (tx) => {
        const { target, otherAdmins } = await lock(tx, id);
        if (id === actorId) throw cannotChangeSelf();
        if (target.status === "active" && target.isAdmin && otherAdmins === 0) throw lastAdmin();
        // Sessions, accounts and links cascade; maps and keys keep a null user.
        await tx.delete(schema.users).where(eq(schema.users.id, id));
        await notifyCatalog(tx, { entity: "user", id, action: "delete" });
      });
    },

    async rename(id, name) {
      await db.transaction(async (tx) => {
        await tx
          .update(schema.users)
          .set({ name, updatedAt: new Date() })
          .where(eq(schema.users.id, id));
        await notifyCatalog(tx, { entity: "user", id, action: "update" });
      });
    },

    async invitation(token) {
      const [row] = await db
        .select({
          kind: schema.invitations.kind,
          name: schema.users.name,
          email: schema.users.email,
          expiresAt: schema.invitations.expiresAt,
        })
        .from(schema.invitations)
        .innerJoin(schema.users, eq(schema.users.id, schema.invitations.userId))
        .where(
          and(
            eq(schema.invitations.tokenHash, hashToken(token)),
            isNull(schema.invitations.usedAt),
            sql`${schema.invitations.expiresAt} > now()`,
            eq(schema.users.status, "active"),
          ),
        );
      if (!row) throw invalidLink();
      return row;
    },

    async acceptInvitation(token, password) {
      const passwordHash = await options.hashPassword(password);
      await db.transaction(async (tx) => {
        // A link works exactly once: of two concurrent uses, one updates the row.
        const [link] = await tx
          .update(schema.invitations)
          .set({ usedAt: sql`now()` })
          .where(
            and(
              eq(schema.invitations.tokenHash, hashToken(token)),
              isNull(schema.invitations.usedAt),
              sql`${schema.invitations.expiresAt} > now()`,
            ),
          )
          .returning({ userId: schema.invitations.userId });
        if (!link) throw invalidLink();
        const [user] = await tx
          .select({ status: schema.users.status })
          .from(schema.users)
          .where(eq(schema.users.id, link.userId))
          .for("update");
        // Thrown inside the transaction: the link stays unused.
        if (user?.status !== "active") throw invalidLink();

        const updated = await tx
          .update(schema.accounts)
          .set({ password: passwordHash, updatedAt: new Date() })
          .where(
            and(
              eq(schema.accounts.userId, link.userId),
              eq(schema.accounts.providerId, "credential"),
            ),
          )
          .returning({ id: schema.accounts.id });
        if (updated.length === 0) {
          await tx.insert(schema.accounts).values({
            userId: link.userId,
            // better-auth's email-and-password provider, as bootstrap writes it.
            providerId: "credential",
            accountId: link.userId,
            password: passwordHash,
          });
        }
        // A new password signs the user out everywhere.
        await tx.delete(schema.sessions).where(eq(schema.sessions.userId, link.userId));
      });
    },
  };
}
