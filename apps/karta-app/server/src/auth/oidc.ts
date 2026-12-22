/**
 * Sign-in with one OpenID Connect provider (D-137): better-auth's generic
 * OAuth plugin, from the environment, and the role rules better-auth leaves to
 * Karta.
 *
 * - The provider's claims are read once per sign-in, in `mapProfileToUser`.
 *   What they say about the role is kept for a moment (`SignInClaims`), keyed
 *   by email, and taken by the database hooks of the same sign-in: one to give
 *   a just-in-time user a role, one to re-read a mapped role before the session.
 * - Users created by an admin, and the first admin, are inserted by Karta, not
 *   by better-auth, so the create hook sees only just-in-time users.
 */
import { genericOAuth } from "better-auth/plugins/generic-oauth";
import { and, count, eq, ne, sql } from "drizzle-orm";
import { notifyCatalog } from "../catalog/notify.js";
import type { OidcSettings } from "../config.js";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";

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

/** The role name of the first mapped group the claims hold; undefined when none. */
export function mappedRole(
  claims: Record<string, unknown>,
  mapping: NonNullable<OidcSettings["roleMapping"]>,
): string | undefined {
  const groups = new Set(claimValues(claims, mapping.claim));
  return mapping.map.find(([group]) => groups.has(group))?.[1];
}

interface Pending {
  /** The mapped role name; null: no mapped group; undefined: no mapping configured. */
  role: string | null | undefined;
  expires: number;
}

/** What a sign-in's claims said, from `mapProfileToUser` to the hooks of the same sign-in. */
export interface SignInClaims {
  set(email: string, role: string | null | undefined): void;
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
    set(email, role) {
      const key = email.toLowerCase();
      entries.delete(key);
      if (entries.size >= CLAIMS_MAX) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
      entries.set(key, { role, expires: now() + CLAIMS_TTL_MS });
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
            const role = settings.roleMapping
              ? (mappedRole(raw, settings.roleMapping) ?? null)
              : undefined;
            claims.set(email, role);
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

interface RoleRow {
  id: string;
  name: string;
  isAdmin: boolean;
}

async function roleNamed(db: Db, name: string): Promise<RoleRow | undefined> {
  const [row] = await db
    .select({ id: schema.roles.id, name: schema.roles.name, isAdmin: schema.roles.isAdmin })
    .from(schema.roles)
    .where(sql`lower(${schema.roles.name}) = lower(${name})`);
  return row;
}

/**
 * The role a sign-in gives: the mapped one, else the default, which may not be
 * an admin role. Undefined, logged: the sign-in is refused.
 */
async function roleFor(
  db: Db,
  settings: OidcSettings,
  pending: Pending | undefined,
  email: string,
  log: Log,
): Promise<RoleRow | undefined> {
  const mapped = pending?.role ?? undefined;
  const name = mapped ?? settings.defaultRole;
  if (!name) {
    log(`single sign-on: ${email} has no mapped group and there is no default role; refused.`);
    return undefined;
  }
  const role = await roleNamed(db, name);
  if (!role) {
    log(`single sign-on: no role is named "${name}"; ${email} refused.`);
    return undefined;
  }
  if (role.isAdmin && mapped === undefined) {
    log(
      `single sign-on: the default role "${name}" is an admin role, which it may not be; ${email} refused.`,
    );
    return undefined;
  }
  return role;
}

/**
 * The database hooks single sign-on needs (D-137); each returns what
 * better-auth's hooks take: false refuses.
 */
export function oidcHooks(settings: OidcSettings, claims: SignInClaims, db: Db, log: Log) {
  return {
    /** A just-in-time user: the mapped role, or the default one. */
    async beforeUserCreate(user: { email: string } & Record<string, unknown>) {
      const pending = claims.peek(user.email);
      const role = await roleFor(db, settings, pending, user.email, log);
      if (!role) return false;
      return { data: { ...user, roleId: role.id, status: "active" } };
    },

    /**
     * Before the session of a sign-in through the provider: with a mapping,
     * the role its claims give, the last active admin excepted.
     */
    async beforeSession(userId: string): Promise<boolean> {
      const [user] = await db
        .select({
          email: schema.users.email,
          roleId: schema.users.roleId,
          isAdmin: schema.roles.isAdmin,
        })
        .from(schema.users)
        .innerJoin(schema.roles, eq(schema.users.roleId, schema.roles.id))
        .where(eq(schema.users.id, userId));
      if (!user) return false;
      const pending = claims.take(user.email);
      // A password sign-in, or no mapping: roles stay as set in Karta.
      if (!pending || !settings.roleMapping) return true;
      const role = await roleFor(db, settings, pending, user.email, log);
      if (!role) return false;
      if (role.id === user.roleId) return true;
      return db.transaction(async (tx) => {
        if (user.isAdmin && !role.isAdmin) {
          const [others] = await tx
            .select({ n: count() })
            .from(schema.users)
            .innerJoin(schema.roles, eq(schema.users.roleId, schema.roles.id))
            .where(
              and(
                eq(schema.roles.isAdmin, true),
                eq(schema.users.status, "active"),
                ne(schema.users.id, userId),
              ),
            );
          if ((others?.n ?? 0) === 0) {
            log(
              `single sign-on: ${user.email} maps to "${role.name}", but is the last active admin; the role is kept.`,
            );
            return true;
          }
        }
        await tx.update(schema.users).set({ roleId: role.id }).where(eq(schema.users.id, userId));
        await notifyCatalog(tx, { entity: "user", id: userId, action: "update" });
        log(`single sign-on: ${user.email} now has the role "${role.name}" from the provider.`);
        return true;
      });
    },
  };
}
