import { AsyncLocalStorage } from "node:async_hooks";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { verifyPassword } from "better-auth/crypto";
import { and, eq } from "drizzle-orm";
import type { SsoSettings } from "../config.js";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { reason } from "../reason.js";
import { endAccess, SAME_PASSWORD } from "../users/password.js";
import { authLogger } from "./log.js";
import { createSignInClaims, type SignOnChange, ssoHooks, ssoPlugin } from "./sso.js";
import { createAuthDb } from "./transactions.js";

/**
 * How the sign-in cookies are named and sent (D-257). Over HTTPS they carry the
 * `__Host-` prefix, as `__Host-karta.session_token`: a browser takes such a
 * cookie only with `Secure`, `Path=/` and no `Domain`, so no other host under
 * the same parent domain can set or shadow it. better-auth's own switch gives
 * `__Secure-`, which allows a `Domain`; so it is off and the prefix is ours.
 * Over plain HTTP browsers refuse both prefixes, and the names stay better-auth's.
 */
export function cookieSettings(publicAppUrl: string) {
  if (!publicAppUrl.startsWith("https://")) return { useSecureCookies: false };
  return {
    useSecureCookies: false,
    cookiePrefix: "__Host-karta",
    defaultCookieAttributes: { secure: true },
  };
}

export interface AuthOptions {
  db: Db;
  /** KARTA_AUTH_SECRET: signs session cookies. */
  secret: string;
  /** The public app URL: over HTTPS the cookies are Secure and bound to its host (D-257). */
  publicAppUrl: string;
  /** Sign-in with one provider (D-137, D-194); undefined: off. */
  sso?: SsoSettings | undefined;
  log?: ((message: string) => void) | undefined;
  /**
   * Called after a session starts, by password or single sign-on, with the
   * path that started it: the audit log records sign-ins (D-145). Best effort.
   */
  onSignIn?: ((userId: string, path: string) => Promise<void>) | undefined;
  /** Called after someone changed their password, for the audit log (D-223). Best effort. */
  onPasswordChange?: ((userId: string, path: string) => Promise<void>) | undefined;
  /**
   * Called after single sign-on made someone's account or changed their role or
   * teams (D-167), for the audit log. Best effort.
   */
  onSignOnChange?: ((userId: string, change: SignOnChange) => Promise<void>) | undefined;
}

/** Minimum password length for every account, including the first admin. */
export const MIN_PASSWORD_LENGTH = 12;

/**
 * The only routes of better-auth that anyone can call (D-223). Karta uses no
 * others, and they go round its rules on accounts (D-194). Compared with the path
 * as it was sent, so one written in another way is closed too.
 */
const OPEN_ROUTES =
  /^(GET \/(callback\/[^/]+|error|get-session)|POST \/(change-password|sign-in\/(email|social)|sign-out))$/;

const isOpen = (request: Request) =>
  OPEN_ROUTES.test(
    `${request.method} ${new URL(request.url).pathname.replace(/^\/api\/auth(?=\/)/, "")}`,
  );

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
  onPasswordChange,
  onSignOnChange,
}: AuthOptions) {
  const authDb = createAuthDb(db);
  const claims = createSignInClaims();
  /** The stored hash this request's password was compared with. */
  const compared = new AsyncLocalStorage<{ hash?: string }>();
  /** Whether that is still the person's password: a reset may have overtaken the request. */
  const stillTheirs = async (userId: string) => {
    const [account] = await authDb.hooks
      .select({ password: schema.accounts.password })
      .from(schema.accounts)
      .where(and(eq(schema.accounts.userId, userId), eq(schema.accounts.providerId, "credential")));
    return account?.password != null && account.password === compared.getStore()?.hash;
  };
  const lockPerson = (userId: string) =>
    authDb.hooks
      .select({ id: schema.users.id, mustChangePassword: schema.users.mustChangePassword })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .for("update");
  const warn = log ?? ((m: string) => console.warn(`[karta-app] ${m}`));
  const sso = settings
    ? ssoHooks(settings, claims, authDb.hooks, warn, async (userId, change) => {
        await onSignOnChange?.(userId, change).catch((error) =>
          (log ?? console.warn)(
            `audit: could not record a change by single sign-on: ${reason(error)}`,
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
    ...authLogger(warn),
    // Off: Karta limits /api/auth/* itself, keyed on its own client-address rule
    // (D-121). better-auth's limiter trusts X-Forwarded-For whatever the deployment.
    rateLimit: { enabled: false },
    database: drizzleAdapter(authDb.adapter, {
      provider: "pg",
      usePlural: true,
      // A person, their account and their own team (D-195) are made together, or none is.
      transaction: true,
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
      password: {
        verify: (given) => {
          const store = compared.getStore();
          if (store) store.hash = given.hash;
          return verifyPassword(given);
        },
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        // A sign-in goes through the redirect, which ties it to this browser (D-223).
        if (ctx.path === "/sign-in/social" && ctx.body?.idToken !== undefined) {
          throw new APIError("BAD_REQUEST", {
            code: "ID_TOKEN_NOT_SUPPORTED",
            message: "Sign in through the provider's page; an ID token alone is not taken.",
          });
        }
        // Not the client's to choose (D-223).
        if (ctx.path === "/change-password") {
          return { context: { body: { ...ctx.body, revokeOtherSessions: true } } };
        }
      }),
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
      ...cookieSettings(publicAppUrl),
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
          }
        : {}),
      account: {
        ...(sso
          ? {
              create: {
                before: async (account) => {
                  await sso.beforeAccountCreate(account.userId);
                  return sso.dropTokens();
                },
              },
            }
          : {}),
        update: {
          before: async (_, context) => {
            // In the transaction that stores a changed password.
            const userId = context?.context.session?.user.id;
            if (context?.path === "/change-password" && userId) {
              const [person] = await lockPerson(userId);
              // A reset came first: this was the password before it.
              if (!(await stillTheirs(userId))) {
                throw new APIError("BAD_REQUEST", {
                  code: "INVALID_PASSWORD",
                  message: "Invalid password",
                });
              }
              // The password they were given was temporary (D-259): the current one
              // was just checked, so the same again would keep it.
              if (person?.mustChangePassword) {
                if (context.body?.newPassword === context.body?.currentPassword) {
                  throw new APIError("BAD_REQUEST", {
                    code: SAME_PASSWORD.code.toUpperCase(),
                    message: SAME_PASSWORD.message,
                  });
                }
                await authDb.hooks
                  .update(schema.users)
                  .set({ mustChangePassword: false })
                  .where(eq(schema.users.id, userId));
              }
              await endAccess(authDb.hooks, userId);
            }
            return sso?.dropTokens();
          },
        },
      },
      session: {
        delete: {
          // First the person, then their sessions, as a reset does: the two never deadlock.
          before: async (session, context) => {
            if (context?.path === "/change-password") await lockPerson(session.userId);
          },
        },
        create: {
          // A disabled user cannot start a session.
          before: async (session, context) => {
            const [user] = await authDb.hooks
              .select({ status: schema.users.status })
              .from(schema.users)
              .where(eq(schema.users.id, session.userId));
            if (user?.status !== "active") return false;
            return sso ? sso.beforeSession(session.userId, context?.path) : true;
          },
          after: async (session, context) => {
            // Disabled between the check above and now: the sessions that ended with
            // it did not include this one.
            const [user] = await authDb.hooks
              .select({ status: schema.users.status })
              .from(schema.users)
              .where(eq(schema.users.id, session.userId));
            const path = `/api/auth${context?.path ?? ""}`;
            // The session that goes on after a changed password is no sign-in.
            if (context?.path === "/change-password") {
              await onPasswordChange?.(session.userId, path).catch((error) =>
                warn(`audit: could not record a changed password: ${(error as Error).message}`),
              );
              return;
            }
            const signsIn = context?.path === "/sign-in/email";
            // So too when a new password was set since this one was compared (D-223).
            if (user?.status !== "active" || (signsIn && !(await stillTheirs(session.userId)))) {
              await authDb.hooks
                .delete(schema.sessions)
                .where(eq(schema.sessions.token, session.token));
              return;
            }
            await onSignIn?.(session.userId, path).catch((error) =>
              (log ?? console.warn)(`audit: could not record a sign-in: ${reason(error)}`),
            );
          },
        },
      },
    },
  });
  return {
    ...auth,
    // Each request has its own sign-in claims, gone when it ends (D-167).
    handler: async (request: Request) => {
      if (!isOpen(request)) {
        return Response.json(
          { code: "NOT_FOUND", message: "There is no such route." },
          { status: 404 },
        );
      }
      const answer = await compared.run({}, () => claims.run(() => auth.handler(request)));
      // A person coming back from the provider gets the sign-in page, never a bare
      // error: say, when an admin deletes them at this moment.
      const callback = new URL(request.url).pathname.startsWith("/api/auth/callback/");
      if (!callback || answer.status < 500) return answer;
      return new Response(null, {
        status: 302,
        headers: { location: `${publicAppUrl.replace(/\/+$/, "")}/login?error=sign_in_failed` },
      });
    },
  };
}

export type Auth = ReturnType<typeof createAuth>;
