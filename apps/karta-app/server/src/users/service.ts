/**
 * Users and their one-time links (D-082). Admins create users and hand over
 * an invite link; the user sets their own password on it. A reset link works
 * the same way. Only the hex SHA-256 of a link's token is stored.
 *
 * - The last active user who is an admin can never be disabled, demoted
 *   or deleted: the check runs after locking the active admins' rows, so two
 *   concurrent demotions cannot both pass.
 * - An admin cannot disable, delete or change the role of themselves.
 * - Every change notifies the catalog (entity `user`): personal keys carry
 *   their user's role, teams and active flag (D-085, D-166).
 * - A password set through a link signs the user out everywhere and revokes
 *   their keys that write (D-172).
 * - With a mailer (D-120), a new link is also emailed, after the transaction
 *   commits. A failed send never fails the request or undoes the link: the
 *   admin gets the link and the delivery's outcome.
 * - Webhooks go on when the admin who set them up is one no longer, unless the
 *   request asks to turn them off, in the same transaction (D-224).
 */
import { createHash, randomBytes } from "node:crypto";
import { verifyPassword } from "better-auth/crypto";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { AuditService } from "../audit/service.js";
import { can, type UserRole } from "../auth/roles.js";
import { OUTER_USER_ID, teamsOfUser, type UserTeam } from "../auth/teams.js";
import { notifyCatalog } from "../catalog/notify.js";
import type { Db } from "../db/client.js";
import { pgError } from "../db/errors.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { ApiError, notThere } from "../errors.js";
import type { Mailer } from "../mail/mailer.js";
import { inviteMail, type MailContent, resetMail } from "../mail/templates.js";
import { replaceTeams, UUID } from "../teams/members.js";
import { installationUsed, type StorageLimit, used, usedByAll } from "../uploads/limit.js";
import { unusedBytes } from "../uploads/unused.js";
import { type TurningOff, turnOffWebhooksOf } from "../webhooks/turn-off.js";
import { forgetApproval } from "./approval.js";
import { lockUser } from "./lock.js";
import { endAccess, SAME_PASSWORD } from "./password.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export type UserStatus = "active" | "disabled";
export type LinkKind = "invite" | "reset";

export interface UserJson {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  /** By name. */
  teams: UserTeam[];
  /** The team made with their account (D-195), whoever is in it now. */
  personalTeam: UserTeam | null;
  status: UserStatus;
  /** There is a credential account. */
  hasPassword: boolean;
  /** `password`, and the type of a sign-in provider they have used (D-194). */
  signsInWith: string[];
  /** A deletion with their data has begun and is not finished (D-197). */
  deletionStarted: boolean;
  /** There is an unused, unexpired invite link. */
  invitePending: boolean;
  /** Bytes that count for their storage limit (D-196), also when they have none. */
  storageUsed: number;
  createdAt: Date;
}

export interface StorageJson {
  used: number;
  /** Of `used`: uploaded files that no layer uses (D-258). */
  unused: number;
  /** After how many days such a file is deleted; null: never. */
  unusedDays: number | null;
  /** Null: none. */
  limit: number | null;
  /** What everyone stores together, and the most that may be (D-263); left out: no such limit. */
  installation?: { used: number; limit: number };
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
  role: UserRole;
  teamIds?: readonly string[] | undefined;
}

export interface UserChanges {
  name?: string | undefined;
  role?: UserRole | undefined;
  /** Replaces the whole set. */
  teamIds?: readonly string[] | undefined;
  status?: UserStatus | undefined;
}

/** What an update changed of someone's access, for the audit log (D-145). */
export interface AccessChanges {
  role?: { from: UserRole; to: UserRole };
  teamsAdded?: UserTeam[];
  teamsRemoved?: UserTeam[];
}

export interface UserService {
  list(): Promise<UserJson[]>;
  /** The most each person may store, in bytes (D-196); null: no limit. Admins never have one. */
  storageLimit(): number | null;
  /** What the person uses, and the limit that holds for them. */
  storage(user: { id: string; isAdmin: boolean }): Promise<StorageJson>;
  /** Active, with no password; answers the invite link to hand over, and its email's delivery. */
  create(
    input: NewUser,
    actorId: string,
  ): Promise<{ user: UserJson; link: LinkJson; delivery: Delivery }>;
  /**
   * With `turnOffWebhooks`, also turns off the webhooks they set up, in that
   * admin's name (D-224); 409 still_admin when they stay an active admin.
   */
  update(
    id: string,
    changes: UserChanges,
    actorId: string,
    turnOffWebhooks?: TurningOff | undefined,
  ): Promise<{ user: UserJson; changes: AccessChanges }>;
  /** A new invite or reset link; earlier unused links of the user stop working. */
  createLink(id: string, actorId: string): Promise<{ link: LinkJson; delivery: Delivery }>;
  /**
   * Forgot password (D-120): for an active user with this email, a link as
   * createLink makes it, with no actor, then its email. Nothing for an unknown
   * or disabled address. Throws only if the database fails; a failed send is
   * returned.
   */
  requestPasswordReset(email: string): Promise<Delivery>;
  /** The account only: their maps and personal team stay. With the data: deletion.ts (D-197). */
  remove(id: string, actorId: string, turnOffWebhooks?: TurningOff | undefined): Promise<void>;
  /** The user's own name (PATCH /api/me). */
  rename(id: string, name: string): Promise<void>;
  /** What a link is for, if it can still be used; 404 invalid_link otherwise. */
  invitation(token: string): Promise<InvitationJson>;
  /** Sets the password once, signs the user out everywhere and stops their write keys. Whose it was. */
  acceptInvitation(token: string, password: string): Promise<{ userId: string; kind: LinkKind }>;
}

export interface UserServiceOptions extends StorageLimit {
  publicAppUrl: string;
  /** better-auth's hasher, as bootstrap uses it. */
  hashPassword: (password: string) => Promise<string>;
  /** For the webhooks turned off with a person (D-224), in the same transaction. */
  audit: Pick<AuditService, "record">;
  /** Emails new links (D-120); without one, email is off and `delivery` is null. */
  mailer?: Mailer | null | undefined;
  /** KARTA_UNUSED_UPLOAD_DAYS (D-258), for what the panel says. */
  unusedUploadDays?: number | undefined;
  now?: () => Date;
}

export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const RESET_TTL_MS = 24 * 60 * 60 * 1000;

export const userNotFound = (id: string) => notThere("user", id);
const invalidLink = () =>
  new ApiError(404, "invalid_link", "This link is unknown, used or expired.");
export const lastAdmin = () => new ApiError(409, "last_admin", "This would leave no active admin.");
export const cannotChangeSelf = () =>
  new ApiError(
    409,
    "cannot_change_self",
    "You cannot disable, delete or change the role of yourself.",
  );

const stillAdmin = () =>
  new ApiError(
    409,
    "still_admin",
    "This person stays an active admin, so their webhooks were not turned off and nothing was changed.",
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
        role: u.role,
        teams: teamsOfUser,
        personalTeam: sql<UserTeam | null>`(
          select json_build_object('id', p.id, 'name', p.name) from ${schema.teams} p
          where p.personal_user_id = ${OUTER_USER_ID}
        )`,
        status: u.status,
        hasPassword: sql<boolean>`exists (
          select 1 from ${schema.accounts}
          where ${schema.accounts.userId} = ${OUTER_USER_ID}
            and ${schema.accounts.providerId} = 'credential'
        )`,
        signsInWith: sql<string[]>`array(
          select case sa.provider_id when 'credential' then 'password' else sa.provider_id end
          from ${schema.accounts} sa where sa.user_id = ${OUTER_USER_ID} order by sa.provider_id
        )`,
        deletionStarted: sql<boolean>`exists (
          select 1 from ${schema.instanceSettings} pd
          where pd.key = 'person_deletion:' || ${OUTER_USER_ID}::text
        )`,
        invitePending: sql<boolean>`exists (
          select 1 from ${schema.invitations}
          where ${schema.invitations.userId} = ${OUTER_USER_ID}
            and ${schema.invitations.kind} = 'invite'
            and ${schema.invitations.usedAt} is null
            and ${schema.invitations.expiresAt} > now()
        )`,
        createdAt: u.createdAt,
      })
      .from(u)
      .where(id === undefined ? undefined : eq(u.id, id))
      .orderBy(asc(u.name), asc(u.id));
    const bytes =
      id === undefined ? await usedByAll(tx) : new Map([[id, rows[0] ? await used(tx, id) : 0]]);
    return rows.map((row) => ({ ...row, storageUsed: bytes.get(row.id) ?? 0 }));
  }

  async function one(tx: Db | Tx, id: string): Promise<UserJson> {
    const [user] = await select(tx, id);
    if (!user) throw userNotFound(id);
    return user;
  }

  async function lock(tx: Tx, id: string) {
    const locked = UUID.test(id) ? await lockUser(tx, id) : undefined;
    if (!locked) throw userNotFound(id);
    return locked;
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
    if (!row) throw userNotFound(id);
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

  /** What a link is for, while it can be used. */
  async function usableLink(token: string): Promise<InvitationJson> {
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
  }

  const storageLimit = () => options.userStorageMaxBytes ?? null;

  return {
    list: () => select(db),
    storageLimit,
    storage: async (user) => ({
      used: await used(db, user.id),
      unused: await unusedBytes(db, user.id),
      limit: user.isAdmin ? null : storageLimit(),
      // Left out without the setting: then nothing is asked or said.
      ...(options.storageMaxBytes === undefined
        ? {}
        : {
            installation: { used: await installationUsed(db), limit: options.storageMaxBytes },
          }),
      unusedDays: options.unusedUploadDays || null,
    }),

    async create(input, actorId) {
      const email = input.email.trim().toLowerCase();
      try {
        const created = await transact(db, async (tx) => {
          const [taken] = await tx
            .select({ id: schema.users.id })
            .from(schema.users)
            .where(sql`lower(${schema.users.email}) = ${email}`);
          if (taken) throw new ApiError(409, "email_taken", `A user with ${email} exists.`);
          // As bootstrap does: a direct insert, here with no credential account.
          const [row] = await tx
            .insert(schema.users)
            .values({ name: input.name, email, role: input.role, status: "active" })
            .returning({ id: schema.users.id });
          if (!row) throw new Error("Inserting the user returned no row.");
          await replaceTeams(tx, row.id, input.teamIds ?? [], actorId);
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

    update(givenId, changes, actorId, turnOffWebhooks) {
      return transact(db, async (tx) => {
        const { target, otherAdmins } = await lock(tx, givenId);
        const { id } = target;
        const before = await one(tx, id);
        const role = changes.role ?? target.role;
        const roleChanges = role !== target.role;
        const disables = changes.status === "disabled" && target.status !== "disabled";
        if (id === actorId && (roleChanges || disables)) throw cannotChangeSelf();
        const activeAdmin = target.status === "active" && can(target, "administer");
        const activeAdminAfter =
          (changes.status ?? target.status) === "active" && can({ role }, "administer");
        if (activeAdmin && !activeAdminAfter && otherAdmins === 0) throw lastAdmin();
        if (turnOffWebhooks && activeAdminAfter) throw stillAdmin();

        await tx
          .update(schema.users)
          .set({
            ...(changes.name !== undefined ? { name: changes.name } : {}),
            ...(roleChanges ? { role } : {}),
            ...(changes.status !== undefined ? { status: changes.status } : {}),
            updatedAt: new Date(),
          })
          .where(eq(schema.users.id, id));
        const moved =
          changes.teamIds === undefined
            ? undefined
            : await replaceTeams(tx, id, changes.teamIds, actorId);
        // Disabling ends the user's sessions at once (D-082). Enabling does so too: one
        // that began just as they were disabled must not come back to life.
        if (changes.status !== undefined && changes.status !== target.status) {
          await tx.delete(schema.sessions).where(eq(schema.sessions.userId, id));
          // An admin who enables them wants them back: no deletion goes on (D-197).
          await forgetApproval(tx, id);
        }
        if (turnOffWebhooks) {
          await turnOffWebhooksOf(tx, options.audit, target, turnOffWebhooks, "PATCH");
        }
        await notifyCatalog(tx, { entity: "user", id, action: "update" });
        const user = await one(tx, id);
        const teamsAdded = user.teams.filter((t) => moved?.added.includes(t.id));
        const teamsRemoved = before.teams.filter((t) => moved?.removed.includes(t.id));
        return {
          user,
          changes: {
            ...(roleChanges ? { role: { from: target.role, to: role } } : {}),
            ...(teamsAdded.length > 0 ? { teamsAdded } : {}),
            ...(teamsRemoved.length > 0 ? { teamsRemoved } : {}),
          },
        };
      });
    },

    async createLink(givenId, actorId) {
      const { link, email, mail } = await transact(db, async (tx) => {
        const { target } = await lock(tx, givenId);
        const { id } = target;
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
      const made = await transact(db, async (tx) => {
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

    async remove(givenId, actorId, turnOffWebhooks) {
      await transact(db, async (tx) => {
        const { target, otherAdmins } = await lock(tx, givenId);
        const { id } = target;
        if (id === actorId) throw cannotChangeSelf();
        if (target.status === "active" && can(target, "administer") && otherAdmins === 0)
          throw lastAdmin();
        if (turnOffWebhooks) {
          await turnOffWebhooksOf(tx, options.audit, target, turnOffWebhooks, "DELETE");
        }
        await forgetApproval(tx, id);
        // Sessions, accounts and links cascade; maps and keys keep a null user.
        await tx.delete(schema.users).where(eq(schema.users.id, id));
        await notifyCatalog(tx, { entity: "user", id, action: "delete" });
      });
    },

    async rename(id, name) {
      await transact(db, async (tx) => {
        await tx
          .update(schema.users)
          .set({ name, updatedAt: new Date() })
          .where(eq(schema.users.id, id));
        await notifyCatalog(tx, { entity: "user", id, action: "update" });
      });
    },

    invitation: usableLink,

    async acceptInvitation(token, password) {
      // Hashing is slow on purpose, and anyone may ask: only for a link that works (D-223).
      await usableLink(token);
      const passwordHash = await options.hashPassword(password);
      return transact(db, async (tx) => {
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
          .returning({ userId: schema.invitations.userId, kind: schema.invitations.kind });
        if (!link) throw invalidLink();
        const [user] = await tx
          .select({
            status: schema.users.status,
            mustChangePassword: schema.users.mustChangePassword,
          })
          .from(schema.users)
          .where(eq(schema.users.id, link.userId))
          .for("update");
        // Thrown inside the transaction: the link stays unused.
        if (user?.status !== "active") throw invalidLink();
        // The password they were given was temporary (D-259): a link replaces it
        // too, but not with the same one.
        if (user.mustChangePassword) {
          const [account] = await tx
            .select({ password: schema.accounts.password })
            .from(schema.accounts)
            .where(
              and(
                eq(schema.accounts.userId, link.userId),
                eq(schema.accounts.providerId, "credential"),
              ),
            );
          if (account?.password && (await verifyPassword({ hash: account.password, password }))) {
            throw new ApiError(400, SAME_PASSWORD.code, SAME_PASSWORD.message);
          }
          await tx
            .update(schema.users)
            .set({ mustChangePassword: false })
            .where(eq(schema.users.id, link.userId));
        }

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
        await endAccess(tx, link.userId);
        return link;
      });
    },
  };
}
