/**
 * Sign-in with one OpenID Connect provider (D-137): better-auth's generic
 * OAuth plugin, from the environment, and the rules on roles and teams (D-167)
 * that better-auth leaves to Karta.
 *
 * - The provider's claims are read once per sign-in, in `mapProfileToUser`.
 *   What they say about the role and the teams is kept for a moment
 *   (`SignInClaims`), keyed by email, and taken by the database hooks of the same
 *   sign-in: one to give a just-in-time user a role, one to apply the mapped
 *   role and teams before the session.
 * - Users created by an admin, and the first admin, are inserted by Karta, not
 *   by better-auth, so the create hook sees only just-in-time users.
 */
import { genericOAuth } from "better-auth/plugins/generic-oauth";
import { asc, eq, inArray, sql } from "drizzle-orm";
import { notifyCatalog } from "../catalog/notify.js";
import type { OidcSettings } from "../config.js";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { addTo, removeFrom, teamIdsOf } from "../teams/members.js";
import { lockUser } from "../users/lock.js";
import { can, MAX_TEAMS_PER_USER, type UserRole } from "./roles.js";

/** The provider id: the redirect URI is `<app>/api/auth/callback/oidc`. */
export const OIDC_PROVIDER = "oidc";

/** How long a sign-in's claims wait for its hooks; a sign-in takes milliseconds. */
const CLAIMS_TTL_MS = 2 * 60_000;
const CLAIMS_MAX = 10_000;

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
  mapping: NonNullable<OidcSettings["roleMapping"]>,
): UserRole | undefined {
  const groups = new Set(claimValues(claims, mapping.claim));
  return mapping.map.find(([group]) => groups.has(group))?.[1];
}

/** The team names of every mapped group the claims hold (D-167), each once. */
export function mappedTeams(
  claims: Record<string, unknown>,
  mapping: NonNullable<OidcSettings["teamMapping"]>,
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
  expires: number;
}

/** What a sign-in's claims said, from `mapProfileToUser` to the hooks of the same sign-in. */
export interface SignInClaims {
  set(email: string, mapped: MappedClaims): void;
  /** The entry, left in place (user creation comes before the session). */
  peek(email: string): Pending | undefined;
  /** The entry, removed. */
  take(email: string): Pending | undefined;
}

export function createSignInClaims(now: () => number = Date.now): SignInClaims {
  const entries = new Map<string, Pending>();
  const live = (email: string) => {
    const key = email.toLowerCase();
    const entry = entries.get(key);
    if (entry && entry.expires <= now()) {
      entries.delete(key);
      return undefined;
    }
    return entry;
  };
  return {
    set(email, mapped) {
      const key = email.toLowerCase();
      entries.delete(key);
      if (entries.size >= CLAIMS_MAX) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
      entries.set(key, { ...mapped, expires: now() + CLAIMS_TTL_MS });
    },
    peek: live,
    take(email) {
      const entry = live(email);
      entries.delete(email.toLowerCase());
      return entry;
    },
  };
}

/** The generic OAuth plugin for the operator's provider. */
export function oidcPlugin(settings: OidcSettings, claims: SignInClaims) {
  return genericOAuth({
    config: [
      {
        providerId: OIDC_PROVIDER,
        name: settings.name,
        discoveryUrl: `${settings.issuer}/.well-known/openid-configuration`,
        clientId: settings.clientId,
        clientSecret: settings.clientSecret,
        scopes: settings.scopes,
        pkce: true,
        // The ID token is checked against the provider's keys, issuer and audience.
        requireIdTokenVerification: true,
        // Off: someone with no Karta user is refused (D-137).
        disableImplicitSignUp: !settings.createUsers,
        mapProfileToUser: (profile) => {
          const raw = profile as Record<string, unknown>;
          const email = typeof raw.email === "string" ? raw.email : undefined;
          if (email) {
            claims.set(email, {
              role: settings.roleMapping
                ? (mappedRole(raw, settings.roleMapping) ?? null)
                : undefined,
              teams: settings.teamMapping ? mappedTeams(raw, settings.teamMapping) : undefined,
            });
          }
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

type Log = (message: string) => void;

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * The role a sign-in gives: the mapped one, else the default, which is never
 * admin (checked at start). Undefined, logged: the sign-in is refused.
 */
function roleFor(
  settings: OidcSettings,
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
  mapping: NonNullable<OidcSettings["teamMapping"]>,
  mapped: readonly string[],
  log: Log,
): Promise<boolean> {
  const key = (name: string) => name.toLowerCase();
  const named = new Map(mapping.map.map(([, name]) => [key(name), name]));
  // Locked, so none can be deleted before the memberships are stored.
  const teams = await tx
    .select({ id: schema.teams.id, name: schema.teams.name })
    .from(schema.teams)
    .where(
      inArray(
        sql`lower(${schema.teams.name})`,
        [...named.keys()].map((k) => sql`lower(${k})`),
      ),
    )
    .orderBy(asc(schema.teams.name), asc(schema.teams.id))
    .for("key share");
  const existing = new Set(teams.map((t) => key(t.name)));
  for (const [k, name] of named) {
    if (!existing.has(k)) log(`single sign-on: no team is named "${name}"; the map skips it.`);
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
  return leaves.length + joins.length > 0;
}

/**
 * The database hooks single sign-on needs (D-137, D-167); each returns what
 * better-auth's hooks take: false refuses.
 */
export function oidcHooks(settings: OidcSettings, claims: SignInClaims, db: Db, log: Log) {
  return {
    /** A just-in-time user: the mapped role, or the default one. Teams follow with the session. */
    async beforeUserCreate(user: { email: string } & Record<string, unknown>) {
      const role = roleFor(settings, claims.peek(user.email), user.email, log);
      if (!role) return false;
      return { data: { ...user, role, status: "active" } };
    },

    /**
     * Before the session of a sign-in through the provider: the role its claims
     * give, with a role map, the last active admin excepted; and the teams they
     * give, with a team map.
     */
    async beforeSession(userId: string): Promise<boolean> {
      const [found] = await db
        .select({ email: schema.users.email })
        .from(schema.users)
        .where(eq(schema.users.id, userId));
      if (!found) return false;
      const pending = claims.take(found.email);
      // A password sign-in, or no map: roles and teams stay as set in Karta.
      if (!pending || !(settings.roleMapping || settings.teamMapping)) return true;
      return db.transaction(async (tx) => {
        const locked = await lockUser(tx, userId);
        if (!locked) return false;
        const { target: user, otherAdmins } = locked;
        let changed = false;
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
            changed = true;
          }
        }
        if (settings.teamMapping) {
          const moved = await syncTeams(tx, user, settings.teamMapping, pending.teams ?? [], log);
          changed ||= moved;
        }
        if (changed) await notifyCatalog(tx, { entity: "user", id: userId, action: "update" });
        return true;
      });
    },
  };
}
