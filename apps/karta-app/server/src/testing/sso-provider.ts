/**
 * A stand-in sign-in provider for tests (D-137, D-194): OpenID Connect with discovery, an
 * authorization endpoint that signs the next user in at once, a token endpoint
 * that checks the client, the code and PKCE, and RS256 ID tokens with the
 * nonce, verifiable through its JWKS. As a plain OAuth 2.0 provider it answers
 * `profile` at /user and `emails` at /emails, as GitHub does. Node only, on 127.0.0.1.
 */
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface ProviderUser {
  sub: string;
  email: string;
  email_verified?: boolean;
  name?: string;
  /** Any other claims, e.g. groups. */
  [claim: string]: unknown;
}

export interface TestProvider {
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** Who the next authorization signs in. */
  user: ProviderUser;
  /** What /user and /emails answer to an access token; `profile` replaces `user` there. */
  profile: unknown;
  emails: unknown;
  /** False: refuses PKCE, as some old providers do. */
  pkce: boolean;
  /** Takes over an answer, to misbehave: true when it did. */
  intercept: ((path: string, res: ServerResponse) => boolean) | undefined;
  /** A signed ID token for someone, as an app of the provider's could have one. */
  idToken(user: ProviderUser): string;
  /** The access tokens it gave out. */
  tokens: Set<string>;
  close(): Promise<void>;
}

const b64url = (data: Buffer | string) => Buffer.from(data).toString("base64url");

export async function startTestProvider(
  clientId = "karta-test",
  clientSecret = "test-secret",
): Promise<TestProvider> {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const kid = "test-key";
  const jwk = { ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" };
  const codes = new Map<
    string,
    { user: ProviderUser; nonce: string | null; challenge: string | null; redirect: string }
  >();
  let issuer = "";

  const idToken = (user: ProviderUser, nonce: string | null) => {
    const now = Math.floor(Date.now() / 1000);
    const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid }));
    const payload = b64url(
      JSON.stringify({
        iss: issuer,
        aud: clientId,
        iat: now,
        exp: now + 300,
        ...(nonce ? { nonce } : {}),
        ...user,
      }),
    );
    const signature = sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), privateKey);
    return `${header}.${payload}.${b64url(signature)}`;
  };

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", issuer);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (provider.intercept?.(url.pathname, res)) return;
    if (req.method === "GET" && (url.pathname === "/user" || url.pathname === "/emails")) {
      if (!provider.tokens.has(req.headers.authorization?.replace(/^Bearer /, "") ?? "")) {
        return json(401, { message: "Bad credentials" });
      }
      return json(200, url.pathname === "/user" ? provider.profile : provider.emails);
    }
    if (req.method === "GET" && url.pathname === "/.well-known/openid-configuration") {
      return json(200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        userinfo_endpoint: `${issuer}/userinfo`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (req.method === "GET" && url.pathname === "/jwks") return json(200, { keys: [jwk] });
    if (req.method === "GET" && url.pathname === "/authorize") {
      const redirect = url.searchParams.get("redirect_uri") ?? "";
      if (url.searchParams.get("client_id") !== clientId || !redirect) {
        return json(400, { error: "invalid_request" });
      }
      const code = randomUUID();
      codes.set(code, {
        user: { ...provider.user },
        nonce: url.searchParams.get("nonce"),
        challenge: url.searchParams.get("code_challenge"),
        redirect,
      });
      const back = new URL(redirect);
      back.searchParams.set("code", code);
      const state = url.searchParams.get("state");
      if (state) back.searchParams.set("state", state);
      res.writeHead(302, { location: back.toString() });
      res.end();
      return;
    }
    if (req.method === "POST" && url.pathname === "/token") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const form = new URLSearchParams(body);
        const basic = req.headers.authorization?.startsWith("Basic ")
          ? Buffer.from(req.headers.authorization.slice(6), "base64").toString().split(":")
          : undefined;
        const id = decodeURIComponent(basic?.[0] ?? form.get("client_id") ?? "");
        const secret = decodeURIComponent(basic?.[1] ?? form.get("client_secret") ?? "");
        if (id !== clientId || secret !== clientSecret)
          return json(401, { error: "invalid_client" });
        const grant = codes.get(form.get("code") ?? "");
        codes.delete(form.get("code") ?? "");
        if (!grant || grant.redirect !== form.get("redirect_uri")) {
          return json(400, { error: "invalid_grant" });
        }
        const verifier = form.get("code_verifier") ?? "";
        const challenge = createHash("sha256").update(verifier).digest("base64url");
        if (!provider.pkce && (grant.challenge || form.has("code_verifier"))) {
          return json(400, { error: "invalid_request", error_description: "no PKCE" });
        }
        if (provider.pkce && (!grant.challenge || grant.challenge !== challenge)) {
          return json(400, { error: "invalid_grant", error_description: "PKCE" });
        }
        const token = randomUUID();
        provider.tokens.add(token);
        return json(200, {
          access_token: token,
          token_type: "Bearer",
          expires_in: 300,
          id_token: idToken(grant.user, grant.nonce),
        });
      });
      return;
    }
    json(404, { error: "not_found" });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const provider: TestProvider = {
    issuer,
    clientId,
    clientSecret,
    user: { sub: "nobody", email: "nobody@example.test" },
    profile: {},
    emails: [],
    pkce: true,
    intercept: undefined,
    idToken: (user) => idToken(user, null),
    tokens: new Set(),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  return provider;
}
