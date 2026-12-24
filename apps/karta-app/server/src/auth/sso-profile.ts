/**
 * Who signed in, from a provider that speaks plain OAuth 2.0 (D-194): GitHub, or
 * any other whose addresses the operator gives. It issues no ID token, so Karta
 * exchanges the code itself and asks for the profile once, at sign-in.
 *
 * A provider can be slow, down or answer anything: every request has a time and
 * a size limit and follows no redirect, and what goes wrong refuses the sign-in.
 * What it answered is never logged, as it can hold a token.
 */
import type { GitHubSettings, OAuth2Settings } from "../config.js";

/** What Karta reads from a provider's profile. */
export interface SsoProfile {
  /** The provider's own id for the person, which never changes. */
  id: string;
  email: string | undefined;
  /** Whether the provider says the address is the person's. */
  emailVerified: boolean;
  name: string | undefined;
  /** The whole profile, for the groups of the role and team maps. */
  raw: Record<string, unknown>;
}

const MAX_ANSWER_BYTES = 1024 * 1024;
export const SSO_TIMEOUT_MS = 10_000;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The value at a dotted path, such as `user.id`; undefined when it leads nowhere. */
export function valueAt(object: Record<string, unknown>, path: string): unknown {
  let value: unknown = object;
  for (const part of path.split(".")) {
    if (!isObject(value) || !Object.hasOwn(value, part)) return undefined;
    value = value[part];
  }
  return value;
}

const text = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;

/**
 * An id as text. A number too large to be exact would be the same for two
 * people, so it is none.
 */
function idText(v: unknown): string | undefined {
  if (typeof v === "number") return Number.isSafeInteger(v) ? String(v) : undefined;
  // Taken as it is: trimmed, two people's could become one.
  return typeof v === "string" && v !== "" && v === v.trim() ? v : undefined;
}

async function request(what: string, url: string, init: RequestInit): Promise<unknown> {
  let res: Response;
  let body = "";
  let size = 0;
  try {
    res = await fetch(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(SSO_TIMEOUT_MS),
      headers: { accept: "application/json", "user-agent": "kartaCMS", ...init.headers },
    });
    const decoder = new TextDecoder();
    for await (const chunk of res.body ?? []) {
      size += chunk.byteLength;
      if (size > MAX_ANSWER_BYTES) throw new Error("the answer is too large");
      body += decoder.decode(chunk, { stream: true });
    }
    body += decoder.decode();
  } catch (error) {
    // Never the message: fetch's own can quote the address or a header.
    const { name, cause } = error as Error & { cause?: { code?: unknown } };
    const code = typeof cause?.code === "string" ? cause.code : name;
    throw new Error(`${what} failed (${size > MAX_ANSWER_BYTES ? "too large" : code})`);
  }
  if (!res.ok) throw new Error(`${what} answered ${res.status}`);
  if (res.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")) {
    return Object.fromEntries(new URLSearchParams(body));
  }
  try {
    return JSON.parse(body);
  } catch {
    throw new Error(`${what} answered something other than JSON`);
  }
}

/** Exchanges the code for an access token. */
export async function exchangeCode(
  settings: GitHubSettings | OAuth2Settings,
  data: { code: string; redirectURI: string; codeVerifier?: string | undefined },
): Promise<{ accessToken: string }> {
  const answer = await request("the token address", settings.tokenUrl, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: data.code,
      redirect_uri: data.redirectURI,
      client_id: settings.clientId,
      client_secret: settings.clientSecret,
      ...(settings.pkce && data.codeVerifier ? { code_verifier: data.codeVerifier } : {}),
    }),
  });
  const token = isObject(answer) ? text(answer.access_token) : undefined;
  if (token && /^[\x21-\x7e]+$/.test(token)) return { accessToken: token };
  // GitHub refuses a code with 200 and `error`, a short word.
  const error = isObject(answer) ? text(answer.error) : undefined;
  const word = error && /^[\w.-]{1,60}$/.test(error) ? ` (${error})` : "";
  throw new Error(`the token address gave no access token${word}`);
}

/** Asks who the token is for. Throws when the provider does not say. */
export async function fetchProfile(
  settings: GitHubSettings | OAuth2Settings,
  accessToken: string,
): Promise<SsoProfile> {
  const headers = { authorization: `Bearer ${accessToken}` };
  const raw = await request("the profile address", settings.profileUrl, { headers });
  if (!isObject(raw)) throw new Error("the profile is not a JSON object");
  if (settings.type === "github") {
    const id = idText(raw.id);
    if (id === undefined) throw new Error("the profile has no id");
    // The profile shows an address only to those who made theirs public.
    const emails = await request("the email address list", settings.emailsUrl, { headers });
    const primary = (Array.isArray(emails) ? emails : []).find(
      (e): e is Record<string, unknown> => isObject(e) && e.primary === true,
    );
    return {
      id,
      email: text(primary?.email),
      emailVerified: primary?.verified === true,
      name: text(raw.name) ?? text(raw.login),
      raw,
    };
  }
  const { fields } = settings;
  const id = idText(valueAt(raw, fields.id));
  if (id === undefined) {
    throw new Error(
      `the profile has no usable id at "${fields.id}" (text, or a whole number up to 2^53)`,
    );
  }
  const verified = valueAt(raw, fields.emailVerified);
  return {
    id,
    email: text(valueAt(raw, fields.email)),
    emailVerified: settings.trustEmail || verified === true || verified === "true",
    name: text(valueAt(raw, fields.name)),
    raw,
  };
}
