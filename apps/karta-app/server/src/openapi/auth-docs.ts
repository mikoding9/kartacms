/**
 * The better-auth routes clients use (D-109): sign in, sign out, the session.
 * The rest of /api/auth/* serves the admin panel's own flows and is not
 * described. better-auth answers errors as `{code, message}`.
 */

import { z } from "zod";
import { APP_NAME } from "../brand.js";
import { named, Timestamp } from "./schemas.js";
import type { RouteDoc } from "./types.js";

const AuthError = named(
  "AuthError",
  "An error from the sign-in service: `code` is stable, e.g. `INVALID_EMAIL_OR_PASSWORD`.",
  z.object({ code: z.string(), message: z.string() }).catchall(z.unknown()),
);

const AuthUser = z
  .object({
    id: z.string(),
    email: z.string(),
    name: z.string(),
    emailVerified: z.boolean(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .catchall(z.unknown());

const SignInBody = z.strictObject({
  email: z.email(),
  password: z.string().min(1),
  rememberMe: z.boolean().optional().meta({
    description: "false: the session ends when the browser closes. Default true.",
  }),
});

export const authDocs: RouteDoc[] = [
  {
    method: "post",
    path: "/auth/sign-in/email",
    operationId: "signIn",
    tag: "Authentication",
    summary: "Sign in",
    description:
      'Signs in with email and password and sets the session cookie. There is no sign-up: an admin invites users. A disabled user cannot sign in.\n\nRate-limited per client address (D-121): sign-in 10 times a minute, the other `POST /api/auth/*` routes 60 times a minute. After 30 wrong passwords for one email address within 10 minutes, from anywhere, each client has 3 tries in 5 minutes for it (D-223). Over a limit the answer is `429` with `Retry-After` and the usual error body, `{"error": "rate_limited", "message": …}`.',
    auth: "public",
    stability: "stable",
    body: SignInBody,
    bodyExamples: {
      "Sign in": { email: "ada@example.org", password: "correct horse battery staple" },
    },
    responses: {
      200: {
        description: "Signed in; the response sets the session cookie.",
        schema: z
          .object({ redirect: z.boolean(), token: z.string(), user: AuthUser })
          .catchall(z.unknown()),
        headers: { "Set-Cookie": "The session cookie." },
      },
    },
    errors: [
      { status: 401, code: "INVALID_EMAIL_OR_PASSWORD", when: "Wrong email or password." },
      { status: 401, code: "FAILED_TO_CREATE_SESSION", when: "The user is disabled." },
    ],
    errorBody: AuthError,
  },
  {
    method: "post",
    path: "/auth/sign-in/social",
    operationId: "signInSso",
    tag: "Authentication",
    summary: "Sign in with single sign-on",
    description:
      "Starts a sign-in through the operator's provider (D-137, D-194), when `GET /api/health` names one in `sso`. Send the browser to the `url` answered; the provider sends it back to `/api/auth/callback/<type>`, which sets the session cookie and redirects to `callbackURL`, or to `errorCallbackURL` with `?error=`: `signup_disabled` (no Karta user, and accounts just in time are off), `account_not_linked` (the provider did not vouch for the email, or the user is linked to another account there), `email_not_verified` (a new person whose email the provider did not confirm), `email_not_found` (the provider gave no email), `unable_to_get_user_info` or `invalid_code` (the provider failed), `unable_to_create_session` (the user is disabled, or the provider's groups give no role), `unable_to_create_user` (no role for a new user). Rate-limited with sign-in.",
    auth: "public",
    stability: "stable",
    body: z.object({
      provider: z
        .enum(["oidc", "github", "oauth2"])
        .meta({ description: "`sso.type` of `GET /api/health`." }),
      callbackURL: z.string().optional().meta({ description: "A path of this app; default /." }),
      errorCallbackURL: z.string().optional(),
    }),
    bodyExamples: {
      "Single sign-on": { provider: "oidc", callbackURL: "/", errorCallbackURL: "/login" },
    },
    responses: {
      200: {
        description:
          "Where to send the browser; the response sets the cookie that carries the state.",
        schema: z.object({ url: z.url(), redirect: z.boolean() }).catchall(z.unknown()),
      },
    },
    errors: [
      {
        status: 400,
        code: "ID_TOKEN_NOT_SUPPORTED",
        when: "`idToken` was sent. A sign-in always goes through the provider's page.",
      },
      { status: 404, code: "PROVIDER_NOT_FOUND", when: "Single sign-on is off." },
    ],
    errorBody: AuthError,
  },
  {
    method: "post",
    path: "/auth/sign-out",
    operationId: "signOut",
    tag: "Authentication",
    summary: "Sign out",
    description: "Ends the session and clears the cookie. Send an empty JSON object as the body.",
    auth: "user",
    stability: "stable",
    body: z.object({}),
    responses: { 200: { description: "Signed out.", schema: z.object({ success: z.boolean() }) } },
    errorBody: AuthError,
  },
  {
    method: "get",
    path: "/auth/get-session",
    operationId: "getSession",
    tag: "Authentication",
    summary: "The current session",
    description: `The session and its user, or \`null\` when signed out. For ${APP_NAME}'s view of the user (role, abilities, teams), use \`GET /api/me\`.`,
    auth: "public",
    stability: "stable",
    responses: {
      200: {
        description: "The session, or null.",
        schema: z
          .object({
            session: z
              .object({ id: z.string(), expiresAt: Timestamp, userId: z.string() })
              .catchall(z.unknown()),
            user: AuthUser,
          })
          .nullable(),
      },
    },
    errorBody: AuthError,
  },
];
