import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";

export interface AuthOptions {
  db: Db;
  /** KARTA_AUTH_SECRET: signs session cookies. */
  secret: string;
  /** The public app URL: cookies are Secure only when it is HTTPS. */
  publicAppUrl: string;
}

/** Minimum password length for every account, including the first admin. */
export const MIN_PASSWORD_LENGTH = 12;

/**
 * Self-hosted auth with better-auth (D-045): email and password, database
 * sessions, tables in the karta schema. Sign-up is disabled: the first admin
 * comes from the environment, and later users are created by admins.
 * Sessions are for /api only; they never go on the tile path (D-044).
 */
export function createAuth({ db, secret, publicAppUrl }: AuthOptions) {
  return betterAuth({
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
    user: {
      additionalFields: {
        // One role per user (D-032); set by kartaCMS, never by the client.
        roleId: { type: "string", required: true, input: false },
        status: { type: "string", required: false, defaultValue: "active", input: false },
      },
    },
    advanced: {
      database: { generateId: "uuid" },
      useSecureCookies: publicAppUrl.startsWith("https://"),
    },
    databaseHooks: {
      session: {
        create: {
          // A disabled user cannot start a session.
          before: async (session) => {
            const [user] = await db
              .select({ status: schema.users.status })
              .from(schema.users)
              .where(eq(schema.users.id, session.userId));
            return user?.status === "active";
          },
        },
      },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;
