/** Which of better-auth's routes the world can call (D-223). No database: closed ones never ask it. */
import { describe, expect, it } from "vitest";
import type { SsoSettings } from "../config.js";
import type { Db } from "../db/client.js";
import { createAuth } from "./auth.js";

const APP_URL = "http://localhost:5173";

const OPEN = [
  "GET /callback/:id",
  "GET /error",
  "GET /get-session",
  "POST /change-password",
  "POST /sign-in/email",
  "POST /sign-in/social",
  "POST /sign-out",
];

/**
 * What Karta doesn't use. If this list no longer matches after an update of
 * better-auth, look at what the new route does before you add it here or open it.
 */
const CLOSED = [
  "GET /account-info",
  "GET /delete-user/callback",
  "GET /list-accounts",
  "GET /list-sessions",
  "GET /ok",
  "GET /reset-password/:token",
  "GET /verify-email",
  "POST /callback/:id",
  "POST /change-email",
  "POST /delete-user",
  "POST /get-access-token",
  "POST /get-session",
  "POST /link-social",
  "POST /refresh-token",
  "POST /request-password-reset",
  "POST /reset-password",
  "POST /revoke-other-sessions",
  "POST /revoke-session",
  "POST /revoke-sessions",
  "POST /send-verification-email",
  "POST /sign-up/email",
  "POST /unlink-account",
  "POST /update-session",
  "POST /update-user",
  "POST /verify-password",
];

const sso = {
  type: "oidc",
  name: "Example",
  clientId: "id",
  clientSecret: "secret",
  scopes: ["openid"],
  issuer: "https://id.example.test",
  createUsers: false,
} as unknown as SsoSettings;

const authWith = (settings?: SsoSettings) =>
  createAuth({
    db: {} as Db,
    secret: "s".repeat(40),
    publicAppUrl: APP_URL,
    sso: settings,
    log: () => {},
  });

describe("better-auth's routes", () => {
  it.each([
    ["without a provider", undefined],
    ["with one", sso],
  ])("are all known, %s", (_, settings) => {
    const endpoints = Object.values(authWith(settings).api) as {
      path?: string;
      options?: { method?: string | string[] };
    }[];
    const routes = endpoints.flatMap(({ path, options }) =>
      path ? [options?.method ?? "ANY"].flat().map((method) => `${method} ${path}`) : [],
    );
    expect(routes.sort()).toEqual([...OPEN, ...CLOSED].sort());
  });

  const { handler } = authWith(sso);
  const ask = (route: string, tail = "") => {
    const [method = "", path = ""] = route.split(" ");
    return handler(
      new Request(`${APP_URL}/api/auth${path.replace(/:\w+/, "x")}${tail}`, {
        method,
        headers: { origin: APP_URL, "content-type": "application/json" },
        ...(method === "POST" ? { body: "{}" } : {}),
      }),
    );
  };

  it.each(CLOSED)("%s is closed, however it is written", async (route) => {
    for (const tail of ["", "/", "?x=1"]) {
      const res = await ask(route, tail);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ code: "NOT_FOUND", message: "There is no such route." });
    }
  });

  it("closes what is written in another way, and what doesn't exist", async () => {
    for (const path of ["/update%2Duser", "//update-user", "/sign-in/../update-user", "/new"]) {
      expect((await ask(`POST ${path}`)).status).toBe(404);
    }
  });
});
