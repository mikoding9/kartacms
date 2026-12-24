import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { eq } from "drizzle-orm";
import type { SsoSettings } from "../config.js";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { createSignInClaims, type SignOnChange, ssoHooks, ssoPlugin } from "./sso.js";

export interface AuthOptions {
  db: Db;
  /** KARTA_AUTH_SECRET: signs session cookies. */
  secret: string;
  /** The public app URL: cookies are Secure only when it is HTTPS. */
  publicAppUrl: string;
  /** Sign-in with one provider (D-137, D-194); undefined: off. */
  sso?: SsoSettings | undefined;
  log?: ((message: string) => void) | undefined;
  /**
   * Called after a session starts, by password or single sign-on, with the
   * path that started it: the audit log records sign-ins (D-145). Best effort.
   */
  onSignIn?: ((userId: string, path: string) => Promise<void>) | undefined;
  /**
   * Called after single sign-on made someone's account or changed their role or
   * teams (D-167), for the audit log. Best effort.
   */
  onSignOnChange?: ((userId: string, change: SignOnChange) => Promise<void>) | undefined;
}

/** Minimum password length for every account, including the first admin. */
export const MIN_PASSWORD_LENGTH = 12;

/**
 * Self-hosted auth with better-auth (D-045): email and password, database
 * sessions, tables in the karta schema. Sign-up is disabled: the first admin
 * comes from the environment, and later users are created by admins.
 * Sessions are for /api only; they never go on the tile path (D-044). With
 * `sso`, one provider is another way to the same session (D-137, D-194).
 */
export function createAuth({
  db,
  secret,
  publicAppUrl,
  sso: settings,
  log,
  onSignIn,
  onSignOnChange,
}: AuthOptions) {
  const claims = createSignInClaims();
  const warn = log ?? ((m: string) => console.warn(`[karta-app] ${m}`));
  const sso = settings
    ? ssoHooks(settings, claims, db, warn, async (userId, change) => {
        await onSignOnChange?.(userId, change).catch((error) =>
          (log ?? console.warn)(
            `audit: could not record a change by single sign-on: ${(error as Error).message}`,
          ),
        );
      })
    : undefined;
  const auth = betterAuth({
    appName: "kartaCMS",
    baseURL: publicAppUrl,
    basePath: "/api/auth",
    secret,
    trustedOrigins: [publicAppUrl],
    // Off: Karta limits /api/auth/* itself, keyed on its own client-address rule
    // (D-121). better-auth's limiter trusts X-Forwarded-For whatever the deployment.
    rateLimit: { enabled: false },
    database: drizzleAdapter(db, {
      provider: "pg",
      usePlural: true,
      schema: {
        users: schema.users,
        sessions: schema.sessions,
        accounts: schema.accounts,
        verifications: schema.verifications,
      },
    }),
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: MIN_PASSWORD_LENGTH,
    },
    plugins: settings ? [ssoPlugin(settings, claims, warn)] : [],
    account: {
      // Its tokens are not kept, so there is nothing to update (D-194).
      updateAccountOnSignIn: false,
      accountLinking: {
        // An existing user is linked on their first sign-in through the provider
        // when it vouches for the email (D-137). The local address was entered
        // by an admin, so it need not be verified here.
        enabled: true,
        requireLocalEmailVerified: false,
      },
    },
    user: {
      ...(sso
        ? {
            validateUserInfo: ({ user, source }) => sso.refuseUser(user, source.action),
          }
        : {}),
      additionalFields: {
        // One of the four roles (D-165); set by kartaCMS, never by the client. The
        // column is NOT NULL; better-auth must not insist on it before the
        // just-in-time hook of single sign-on gives it (D-137).
        role: { type: "string", required: false, input: false },
        status: { type: "string", required: false, defaultValue: "active", input: false },
      },
    },
    advanced: {
      database: { generateId: "uuid" },
      useSecureCookies: publicAppUrl.startsWith("https://"),
    },
    databaseHooks: {
      // Only just-in-time users of single sign-on come through better-auth:
      // Karta inserts every other user itself.
      ...(sso
        ? {
            user: {
              create: {
                before: (user) => sso.beforeUserCreate(user),
                after: (user) => sso.afterUserCreate(user),
              },
            },
            account: { create: { before: async () => sso.dropTokens() } },
          }
        : {}),
      session: {
        create: {
          // A disabled user cannot start a session.
          before: async (session, context) => {
            const [user] = await db
              .select({ status: schema.users.status })
              .from(schema.users)
              .where(eq(schema.users.id, session.userId));
            if (user?.status !== "active") return false;
            return sso ? sso.beforeSession(session.userId, context?.path) : true;
          },
          after: async (session, context) => {
            await onSignIn?.(session.userId, `/api/auth${context?.path ?? ""}`).catch((error) =>
              (log ?? console.warn)(
                `audit: could not record a sign-in: ${(error as Error).message}`,
              ),
            );
          },
        },
      },
    },
  });
  return {
    ...auth,
    // Each request has its own sign-in claims, gone when it ends (D-167).
    handler: (request: Request) => claims.run(() => auth.handler(request)),
  };
}

export type Auth = ReturnType<typeof createAuth>;
