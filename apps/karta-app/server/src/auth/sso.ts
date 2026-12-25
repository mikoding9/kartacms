/**
 * Sign-in with one provider (D-137, D-194): better-auth's generic OAuth plugin,
 * from the environment, and the rules on roles and teams (D-167) that better-auth
 * leaves to Karta. The provider speaks OpenID Connect, or plain OAuth 2.0 as
 * GitHub does (`sso-profile.ts`); after that everything is the same.
 *
 * - What the provider says about someone (its claims, or profile) is read once
 *   per sign-in.
 *   What they say about the role and the teams is kept for the rest of that
 *   request only (`SignInClaims`), with the subject they are about, for its
 *   database hooks: one gives a just-in-time user a role, one applies the mapped
 *   role and teams before the session. The person is the one the subject's
 *   account belongs to, never one with the same email. No other request, a
 *   password sign-in above all, can see them.
 * - Users created by an admin, and the first admin, are inserted by Karta, not
 *   by better-auth, so the create hook sees only just-in-time users.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { genericOAuth } from "better-auth/plugins/generic-oauth";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { notifyCatalog } from "../catalog/notify.js";
import type { SsoSettings } from "../config.js";
import type { Db } from "../db/client.js";
import { transact } from "../db/retry.js";
import * as schema from "../db/schema.js";
import { addTo, removeFrom, teamIdsOf } from "../teams/members.js";
import { makePersonalTeam } from "../teams/personal.js";
import { lockUser } from "../users/lock.js";
import { can, MAX_TEAMS_PER_USER, type UserRole } from "./roles.js";
import { exchangeCode, fetchProfile } from "./sso-profile.js";

type Log = (message: string) => void;

/** The values at a dotted path of the claims, as strings: a string, or an array's strings. */
export function claimValues(claims: Record<string, unknown>, path: string): string[] {
  let value: unknown = claims;
  for (const part of path.split(".")) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
    value = (value as Record<string, unknown>)[part];
  }
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
  return [];
}

/** The role of the first mapped group the claims hold; undefined when none. */
export function mappedRole(
  claims: Record<string, unknown>,
  mapping: NonNullable<SsoSettings["roleMapping"]>,
): UserRole | undefined {
  const groups = new Set(claimValues(claims, mapping.claim));
  return mapping.map.find(([group]) => groups.has(group))?.[1];
}

/** The team names of every mapped group the claims hold (D-167), each once. */
export function mappedTeams(
  claims: Record<string, unknown>,
  mapping: NonNullable<SsoSettings["teamMapping"]>,
): string[] {
  const groups = new Set(claimValues(claims, mapping.claim));
  return [...new Set(mapping.map.filter(([group]) => groups.has(group)).map(([, team]) => team))];
}

/** What the maps make of one sign-in's claims. */
export interface MappedClaims {
  /** The mapped role; null: no mapped group; undefined: no role map configured. */
  role: UserRole | null | undefined;
  /** The mapped team names; undefined: no team map configured. */
  teams: string[] | undefined;
}

interface Pending extends MappedClaims {
  /** A new person is being made in this request (D-195). */
  newUser?: boolean;
  /** The id of the account the claims are about, as `accountIdOf` writes it. */
  subject: string;
  /** Whether the address, as the provider wrote it, is one. */
  validEmail: boolean;
}

/**
 * What an account id starts with: where the ids come from (D-194). Another
 * provider of the same type counts its people from 1 too, so its id 1 must not
 * be this one's. There is only one GitHub.
 */
export function accountOrigin(settings: SsoSettings): string {
  if (settings.type === "oidc") return `${settings.issuer} `;
  if (settings.type === "oauth2") return `${settings.profileUrl}#${settings.fields.id} `;
  return "";
}

/** The provider's id for the person (`sub` in OpenID Connect), as `accounts` holds it. */
export const accountIdOf = (settings: SsoSettings, subject: string): string =>
  `${accountOrigin(settings)}${subject}`;

/** What migration 0046 put before the ids of accounts from before 0.6.0. */
const UNNAMED = "0.5 ";

/**
 * Accounts from before 0.6.0 held the provider's id alone. They came from the
 * issuer that is set now, as only the settings' names change with the upgrade.
 * Until they say so, a new person with a reused address could take one over.
 */
export async function nameAccountOrigins(db: Db, settings: SsoSettings): Promise<void> {
  if (settings.type !== "oidc") return;
  const id = schema.accounts.accountId;
  await db
    .update(schema.accounts)
    .set({
      accountId: sql`${accountOrigin(settings)}::text || substr(${id}, ${UNNAMED.length + 1}::integer)`,
    })
    .where(and(eq(schema.accounts.providerId, "oidc"), sql`starts_with(${id}, ${UNNAMED})`));
}

/**
 * As for people an admin adds: letters of other scripts can look like, and
 * lower-case to, someone else's address.
 */
const isEmail = (v: unknown): boolean =>
  typeof v === "string" && v.length <= 320 && z.email().safeParse(v).success;

const MAX_USER_NAME = 100;

/** The subject of an ID token that has been verified already. */
function subjectOf(idToken: string | undefined): string | undefined {
  try {
    const part = idToken?.split(".")[1] ?? "";
    const { sub } = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return typeof sub === "string" && sub !== "" ? sub : undefined;
  } catch {
    return undefined;
  }
}

/** What a sign-in's claims said, from `mapProfileToUser` to the hooks of the same request. */
export interface SignInClaims {
  /** Runs one request; claims set in it are seen in it alone. */
  run<T>(request: () => T): T;
  set(pending: Pending): void;
  current(): Pending | undefined;
}

export function createSignInClaims(): SignInClaims {
  const requests = new AsyncLocalStorage<{ pending?: Pending }>();
  return {
    run: (request) => requests.run({}, request),
    set(pending) {
      const store = requests.getStore();
      if (store) store.pending = pending;
    },
    current: () => requests.getStore()?.pending,
  };
}

/** The generic OAuth plugin for the operator's provider. */
export function ssoPlugin(settings: SsoSettings, claims: SignInClaims, log: Log) {
  /** Keeps what the maps make of the groups, with whom it is about. */
  const keep = (subject: string, email: unknown, raw: Record<string, unknown>) =>
    claims.set({
      subject: accountIdOf(settings, subject),
      validEmail: isEmail(email),
      role: settings.roleMapping ? (mappedRole(raw, settings.roleMapping) ?? null) : undefined,
      teams: settings.teamMapping ? mappedTeams(raw, settings.teamMapping) : undefined,
    });
  const shared = {
    // The callback is /api/auth/callback/<type>.
    providerId: settings.type,
    name: settings.name,
    clientId: settings.clientId,
    clientSecret: settings.clientSecret,
    scopes: settings.scopes,
    // Off: someone with no Karta user is refused (D-137).
    disableImplicitSignUp: !settings.createUsers,
    // And this: whoever signs in can ask better-auth to lift the other one.
    disableSignUp: !settings.createUsers,
  };
  if (settings.type === "oidc") {
    return genericOAuth({
      config: [
        {
          ...shared,
          discoveryUrl: `${settings.issuer}/.well-known/openid-configuration`,
          pkce: true,
          // The ID token is checked against the provider's keys, issuer and audience.
          requireIdTokenVerification: true,
          accountSubject: ({ tokens }) => {
            const subject = subjectOf(tokens.idToken);
            return subject ? accountIdOf(settings, subject) : "";
          },
          mapProfileToUser: (profile) => {
            const raw = profile as Record<string, unknown>;
            const email = typeof raw.email === "string" ? raw.email : undefined;
            if (typeof raw.sub === "string") keep(raw.sub, raw.email, raw);
            const name =
              (typeof raw.name === "string" && raw.name.trim()) ||
              (typeof raw.preferred_username === "string" && raw.preferred_username.trim()) ||
              email ||
              "";
            return {
              name,
              // A provider whose addresses are its own, but that sends no email_verified (Entra ID).
              ...(settings.trustEmail ? { emailVerified: true } : {}),
            };
          },
        },
      ],
    });
  }
  return genericOAuth({
    config: [
      {
        ...shared,
        authorizationUrl: settings.authorizeUrl,
        tokenUrl: settings.tokenUrl,
        userInfoUrl: settings.profileUrl,
        pkce: settings.pkce,
        getToken: (data) => exchangeCode(settings, data),
        getUserInfo: async ({ accessToken }) => {
          if (!accessToken) return null;
          try {
            const profile = await fetchProfile(settings, accessToken);
            if (!profile.email) {
              log(`single sign-on: ${settings.name} gave no email address; refused.`);
            }
            keep(profile.id, profile.email, profile.raw);
            return {
              id: profile.id,
              email: profile.email,
              emailVerified: profile.emailVerified,
              name: profile.name ?? profile.email,
            };
          } catch (error) {
            log(`single sign-on: ${(error as Error).message}; refused.`);
            return null;
          }
        },
        accountSubject: ({ profile }) =>
          profile.id ? accountIdOf(settings, String(profile.id)) : "",
      },
    ],
  });
}

/** A team as the audit log names it. */
type NamedTeam = { id: string; name: string };

/** What single sign-on did to a person, for the audit log (D-145). */
export interface SignOnChange {
  action: "create" | "update";
  role?: { from: UserRole; to: UserRole } | UserRole | undefined;
  teamsAdded?: NamedTeam[] | undefined;
  teamsRemoved?: NamedTeam[] | undefined;
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * The role a sign-in gives: the mapped one, else the default, which is never
 * admin (checked at start). Undefined, logged: the sign-in is refused.
 */
function roleFor(
  settings: SsoSettings,
  pending: Pending | undefined,
  email: string,
  log: Log,
): UserRole | undefined {
  const role = pending?.role ?? settings.defaultRole;
  if (!role) {
    log(`single sign-on: ${email} has no mapped group and there is no default role; refused.`);
  }
  return role;
}

/**
 * Puts the person in the teams their groups map to, and takes them out of the
 * other teams the map names; teams it does not name are left alone (D-167). A
 * name without a team is logged and skipped, and so are teams over the limit:
 * neither refuses the sign-in. Runs with the person's row locked.
 */
async function syncTeams(
  tx: Tx,
  user: { id: string; email: string },
  mapping: NonNullable<SsoSettings["teamMapping"]>,
  mapped: readonly string[],
  log: Log,
): Promise<{ added: NamedTeam[]; removed: NamedTeam[] }> {
  const key = (name: string) => name.toLowerCase();
  const named = new Map(mapping.map.map(([, name]) => [key(name), name]));
  // Locked, so none can be deleted before the memberships are stored.
  const teams = await tx
    .select({ id: schema.teams.id, name: schema.teams.name })
    .from(schema.teams)
    .where(
      and(
        inArray(
          sql`lower(${schema.teams.name})`,
          [...named.keys()].map((k) => sql`lower(${k})`),
        ),
        // Named after a person, who may have chosen the name themselves (D-195).
        eq(schema.teams.personal, false),
      ),
    )
    .orderBy(asc(schema.teams.name), asc(schema.teams.id))
    .for("key share");
  const existing = new Set(teams.map((t) => key(t.name)));
  for (const [k, name] of named) {
    if (!existing.has(k))
      log(
        `single sign-on: no team is named "${name}"; the map skips it. A personal team doesn't count.`,
      );
  }
  const wanted = new Set(mapped.map(key));
  const current = await teamIdsOf(tx, user.id);
  const leaves = teams.filter((t) => current.has(t.id) && !wanted.has(key(t.name)));
  const joins = teams.filter((t) => !current.has(t.id) && wanted.has(key(t.name)));
  const room = Math.max(0, MAX_TEAMS_PER_USER - (current.size - leaves.length));
  for (const team of joins.splice(room)) {
    log(
      `single sign-on: ${user.email} is in ${MAX_TEAMS_PER_USER} teams already; not added to "${team.name}".`,
    );
  }
  await removeFrom(
    tx,
    user.id,
    leaves.map((t) => t.id),
  );
  await addTo(
    tx,
    user.id,
    joins.map((t) => t.id),
    null,
  );
  for (const t of leaves)
    log(`single sign-on: ${user.email} is no longer in the team "${t.name}".`);
  for (const t of joins) log(`single sign-on: ${user.email} is now in the team "${t.name}".`);
  return { added: joins, removed: leaves };
}

/**
 * The database hooks single sign-on needs (D-137, D-167); each returns what
 * better-auth's hooks take: false refuses.
 */
export function ssoHooks(
  settings: SsoSettings,
  claims: SignInClaims,
  db: Db,
  log: Log,
  onChange: (userId: string, change: SignOnChange) => Promise<void> = async () => {},
) {
  return {
    /**
     * Refuses a new person whose email the provider does not confirm (D-194), and
     * to link the provider's account to someone who already has one
     * with another subject (D-167): the provider gave a reused address to
     * someone else. Better-auth asks before it links by email, once it knows
     * that no account has the subject. Sign-ins by a linked account pass.
     */
    async refuseUser(user: { id?: unknown; emailVerified?: unknown }, action: string) {
      const matched = action === "create-user" || action === "link-account";
      if (matched && claims.current()?.validEmail === false) {
        log("single sign-on: the provider gave something that is no email address; refused.");
        return { error: "email_not_valid" };
      }
      // Anyone can enter someone else's address at a provider that doesn't check it.
      if (action === "create-user" && user.emailVerified !== true) {
        log("single sign-on: the provider did not confirm the email of a new person; refused.");
        return { error: "email_not_verified" };
      }
      if (action !== "link-account") return undefined;
      const [other] = await db
        .select({ id: schema.accounts.id })
        .from(schema.accounts)
        .where(
          and(
            eq(schema.accounts.providerId, settings.type),
            eq(schema.accounts.userId, String(user.id ?? "")),
            sql`starts_with(${schema.accounts.accountId}, ${accountOrigin(settings)})`,
            // Their own, which another sign-in of theirs has made at this moment.
            ne(schema.accounts.accountId, claims.current()?.subject ?? ""),
          ),
        )
        .limit(1);
      if (!other) return undefined;
      log("single sign-on: the email belongs to someone linked to another account; refused.");
      return { error: "account_not_linked" };
    },

    /**
     * In the transaction that makes the account, if there is one (`createAuthDb`).
     *
     * - Someone new gets a team of their own (D-195): without the one, the other
     *   isn't made either.
     * - Someone's account at the provider that was set up before this one goes: it
     *   opens nothing any more, and a person has one of each type. When the link then
     *   fails, they are linked by their verified address the next time.
     */
    async beforeAccountCreate(userId: string) {
      if (claims.current()?.newUser) {
        if (settings.personalTeams) {
          await db.transaction((tx) => makePersonalTeam(tx, userId, settings.personalTeamsPublic));
        }
        return;
      }
      await db
        .delete(schema.accounts)
        .where(
          and(
            eq(schema.accounts.providerId, settings.type),
            eq(schema.accounts.userId, userId),
            sql`not starts_with(${schema.accounts.accountId}, ${accountOrigin(settings)})`,
          ),
        );
    },

    /** The provider's tokens are not kept: Karta asks it nothing after the sign-in (D-194). */
    dropTokens: () => ({
      data: {
        accessToken: null,
        refreshToken: null,
        idToken: null,
        accessTokenExpiresAt: null,
        refreshTokenExpiresAt: null,
      },
    }),

    /** A just-in-time user: the mapped role, or the default one. Teams follow with the session. */
    async beforeUserCreate(user: { email: string } & Record<string, unknown>) {
      const role = roleFor(settings, claims.current(), user.email, log);
      if (!role) return false;
      const pending = claims.current();
      if (pending) pending.newUser = true;
      const name = Array.from(String(user.name ?? ""))
        .slice(0, MAX_USER_NAME)
        .join("");
      return { data: { ...user, name, role, status: "active" } };
    },

    async afterUserCreate(user: { id: string } & Record<string, unknown>) {
      await onChange(user.id, { action: "create", role: user.role as UserRole });
    },

    /**
     * Before a session. When this request read the provider's claims: the role
     * they give, with a role map, the last active admin excepted; and the teams
     * they give, with a team map. A password sign-in reads none, so roles and
     * teams stay as set in Karta. `path`: the better-auth endpoint.
     */
    async beforeSession(userId: string, path: string | undefined): Promise<boolean> {
      if (!settings.roleMapping && !settings.teamMapping) return true;
      const pending = claims.current();
      if (!pending) {
        if (!path?.startsWith("/callback/")) return true;
        log("single sign-on: the provider's claims have no subject; refused.");
        return false;
      }
      // The person the provider means is the one its account belongs to.
      const [account] = await db
        .select({ id: schema.accounts.id })
        .from(schema.accounts)
        .where(
          and(
            eq(schema.accounts.providerId, settings.type),
            eq(schema.accounts.accountId, pending.subject),
            eq(schema.accounts.userId, userId),
          ),
        );
      if (!account) {
        log("single sign-on: the claims are not about the person signing in; refused.");
        return false;
      }
      let change: SignOnChange = { action: "update" };
      const allowed = await transact(db, async (tx) => {
        // Run again after a deadlock: what the undone run noted is not a change.
        change = { action: "update" };
        const locked = await lockUser(tx, userId);
        if (!locked) return false;
        const { target: user, otherAdmins } = locked;
        // Disabled since this sign-in began.
        if (user.status !== "active") return false;
        if (settings.roleMapping) {
          const role = roleFor(settings, pending, user.email, log);
          if (!role) return false;
          const leavesAdmin = can(user, "administer") && !can({ role }, "administer");
          if (leavesAdmin && otherAdmins === 0) {
            log(
              `single sign-on: ${user.email} maps to "${role}", but is the last active admin; the role is kept.`,
            );
          } else if (role !== user.role) {
            await tx.update(schema.users).set({ role }).where(eq(schema.users.id, userId));
            log(`single sign-on: ${user.email} now has the role "${role}" from the provider.`);
            change.role = { from: user.role, to: role };
          }
        }
        if (settings.teamMapping) {
          const moved = await syncTeams(tx, user, settings.teamMapping, pending.teams ?? [], log);
          if (moved.added.length > 0) change.teamsAdded = moved.added;
          if (moved.removed.length > 0) change.teamsRemoved = moved.removed;
        }
        if (change.role || change.teamsAdded || change.teamsRemoved) {
          await notifyCatalog(tx, { entity: "user", id: userId, action: "update" });
        }
        return true;
      });
      if (allowed && (change.role || change.teamsAdded || change.teamsRemoved)) {
        await onChange(userId, change);
      }
      return allowed;
    },
  };
}
