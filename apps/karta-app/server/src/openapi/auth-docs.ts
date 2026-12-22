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
      'Signs in with email and password and sets the session cookie. There is no sign-up: an admin invites users. A disabled user cannot sign in.\n\nRate-limited per client address (D-121): sign-in 10 times a minute, the other `POST /api/auth/*` routes 60 times a minute. Over a limit the answer is `429` with `Retry-After` and the usual error body, `{"error": "rate_limited", "message": …}`.',
    auth: "public",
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
    path: "/auth/sign-out",
    operationId: "signOut",
    tag: "Authentication",
    summary: "Sign out",
    description: "Ends the session and clears the cookie. Send an empty JSON object as the body.",
    auth: "user",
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
    description: `The session and its user, or \`null\` when signed out. For ${APP_NAME}'s view of the user (role, admin), use \`GET /api/me\`.`,
    auth: "public",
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
