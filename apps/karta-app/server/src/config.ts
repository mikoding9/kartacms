import { z } from "zod";
import { USER_ROLES, type UserRole } from "./auth/roles.js";
import { parseExtraCrsList } from "./data/crs.js";
import { type Tasks, tasksWith } from "./jobs/tasks.js";
import { type AllowPrivate, parseAllowPrivate } from "./net/addresses.js";
import { parseSecretsKey } from "./secrets.js";

const SERVER_ROLES = ["api", "tiles", "background"] as const;

/** What this process does (the role flag, D-053, D-185). */
export interface ServerRoles {
  /** /api and the SPA. */
  api: boolean;
  /** /ogc and /pub. */
  tiles: boolean;
  /** Schedules, webhooks and clean-up; it serves only health and metrics. */
  background: boolean;
  /** As written in the environment, sorted: `all`, or for example `api,tiles`. */
  name: string;
}

/** KARTA_SERVER_ROLE: `all`, or some of the roles with commas between them. */
export function parseServerRoles(text: string): ServerRoles {
  const names = text.split(",").map((name) => name.trim());
  const all = names.length === 1 && names[0] === "all";
  if (!all) {
    for (const [i, name] of names.entries()) {
      if (name === "all") throw new Error('"all" stands alone: it is every role');
      if (!SERVER_ROLES.some((role) => role === name)) {
        throw new Error(
          `"${name}" is not a role: use all, or a list of ${SERVER_ROLES.join(", ")}`,
        );
      }
      if (names.indexOf(name) !== i) throw new Error(`names "${name}" twice`);
    }
  }
  const has = (role: string) => all || names.includes(role);
  return {
    api: has("api"),
    tiles: has("tiles"),
    background: has("background"),
    name: names.sort().join(","),
  };
}

export interface Config {
  serverRole: ServerRoles;
  host: string;
  port: number;
  publicAppUrl: string;
  publicStorageUrl: string;
  /** Runtime connection (the karta_app role in the Compose setup). */
  databaseUrl: string;
  /** Migration connection (karta_owner); defaults to databaseUrl (D-047). */
  migrationDatabaseUrl: string;
  /** Applied to every runtime connection (D-050), e.g. "30s". */
  statementTimeout: string;
  /** The most connections in the pool (KARTA_DB_POOL_MAX, D-210). */
  databasePoolMax: number;
  /** The longest a query of a visitor may take or wait (D-223), in milliseconds. */
  publicQueryTimeoutMs: number;
  /** Schema for datasets loaded from uploads (D-048). */
  dataSchema: string;
  storage: {
    endpoint: string;
    bucket: string;
    /** Empty, or ends with "/". Every object key is relative to it (rule 5). */
    prefix: string;
    region: string;
    accessKey: string;
    secretKey: string;
  };
  /** JSON file with the basemaps seeded into an empty table (D-046). */
  basemapSeedFile: string | undefined;
  /** Bundled glyph PBFs, <dir>/<font name>/<range>.pbf (D-064); undefined: the default. */
  glyphsDir: string | undefined;
  /** Built admin SPA; when absent the SPA fallback answers 404. */
  webDist: string | undefined;
  /** Run migrations and seeding at start (under an advisory lock). */
  migrateOnStart: boolean;
  /** Direct connection for the catalog cache's LISTEN; defaults to databaseUrl. */
  listenDatabaseUrl: string;
  /** Safety-net lifetime of the catalog cache, in milliseconds (D-044). */
  catalogTtlMs: number;
  /** Tile tokens (D-044): signing secret, a previous one accepted for rotation, and lifetime. */
  tileTokens: { secret: string; previousSecret: string | undefined; ttlSeconds: number };
  /** Lets outbound requests (basemap styles) reach private addresses: for local setups only (rule 13). */
  outboundAllowPrivate: boolean;
  /**
   * Place search (D-135): a URL template with `{query}` (and optionally
   * `{lang}`) answering GeoJSON; undefined: no place search.
   */
  geocoderUrl: string | undefined;
  /** Said on public maps whose owner has a personal team (D-208). */
  personalMapNote: string | undefined;
  /** Signs session cookies (better-auth). */
  authSecret: string;
  /**
   * First admin, created at start only if no user exists (D-045). `temporary`:
   * they must choose their own password at their first sign-in (D-259).
   */
  firstAdmin: { email: string; password: string; temporary: boolean } | undefined;
  /** Until the downloads of schedules run on the new queue too: for the background role. */
  hatchet: HatchetSettings | undefined;
  /** How each task of the job queue runs, with the operator's limits. */
  tasks: Tasks;
  /** Largest file a browser may upload, in bytes (D-060). */
  uploadMaxBytes: number;
  /** The most each person may store, in bytes (D-196); undefined: no limit. */
  userStorageMaxBytes: number | undefined;
  /** The most the whole installation may store, in bytes (D-263); undefined: no limit. */
  storageMaxBytes: number | undefined;
  /**
   * KARTA_BUILD_GRACE_PERIOD in seconds: how long the worker keeps a replaced build, and
   * karta-app an earlier file of replaced data (D-258).
   */
  buildGraceSeconds: number;
  /** How long a file that no layer uses is kept, in days (D-258); undefined: for ever. */
  unusedUploadDays: number | undefined;
  /** How many files of one person can wait and be loaded at once (D-223). */
  userUnfinishedLoads: number;
  /** Photos and PDFs on features (D-186): the largest file, in bytes, and how many a feature may have. */
  attachments: { maxBytes: number; perFeature: number };
  /** Longest a schedule may take to fetch its file, in milliseconds (D-176). */
  scheduleTimeoutMs: number;
  /** Lifetime of the signed URLs the build redirect answers with (D-080). */
  signedUrlTtlSeconds: number;
  /** Bound of the in-memory PMTiles header and directory cache, in bytes (D-079). */
  pmtilesCacheBytes: number;
  /** OGC API Features (D-088): EPSG codes offered besides the defaults, checked against spatial_ref_sys at start. */
  featuresExtraCrs: number[];
  /** Largest `limit` of an items request; a larger one is cut to it. */
  featuresMaxLimit: number;
  /** Largest table, by estimate, whose unindexed columns can be sorted (D-164). */
  sortMaxRows: number;
  /** The longest a total on a map's page may take (D-212). */
  totalsTimeoutSeconds: number;
  /** Proxy secrets (D-093): 32-byte keys; without `key` no secret can be stored. */
  secrets: { key: Buffer | undefined; previousKey: Buffer | undefined };
  /** The remote-layer proxy and its probes (D-092, D-094). */
  proxy: ProxySettings;
  /** Exports (D-100). The worker reads the timeout and its own concurrency. */
  exports: ExportSettings;
  /** Outgoing email (D-120); undefined: email is off. */
  mail: MailSettings | undefined;
  /** The bearer token of `GET /api/metrics` (D-183); undefined: there is no such route. Never log it. */
  metricsToken: string | undefined;
  /** The client address is the last X-Forwarded-For entry (D-121): only behind a proxy. */
  trustProxy: boolean;
  /** Sign-in with one OpenID Connect provider (D-137, D-194); undefined: off. */
  sso: SsoSettings | undefined;
}

/** What every kind of provider has (D-137, D-167, D-194). */
interface SsoShared {
  clientId: string;
  /** Never log it. */
  clientSecret: string;
  /** The sign-in button says "Sign in with <name>". */
  name: string;
  /** Match existing users by email even when the provider doesn't say it is verified. */
  trustEmail: boolean;
  /** Make an account for someone who has none; off: refused. */
  createUsers: boolean;
  /** Give someone whose account sign-in makes a team of their own (D-195). */
  personalTeams: boolean;
  /** Whether such a team may make its layers and maps public (D-208). */
  personalTeamsPublic: boolean;
  /** For new users, and for people with no mapped group; never admin (D-167). */
  defaultRole: Exclude<UserRole, "admin"> | undefined;
  /** Groups to roles: the first in the map's order wins. */
  roleMapping: { claim: string; map: [string, UserRole][] } | undefined;
  /** Groups to teams: every one counts. */
  teamMapping: { claim: string; map: [string, string][] } | undefined;
}

export interface OidcSettings extends SsoShared {
  type: "oidc";
  /** The issuer; its discovery document is `<issuer>/.well-known/openid-configuration`. */
  issuer: string;
  scopes: string[];
}

/** The addresses of a provider without discovery. */
interface PlainOAuth {
  authorizeUrl: string;
  tokenUrl: string;
  profileUrl: string;
  scopes: string[];
  pkce: boolean;
}

export interface GitHubSettings extends SsoShared, PlainOAuth {
  type: "github";
  /** The profile often has no address; this lists them, with which are verified. */
  emailsUrl: string;
}

export interface OAuth2Settings extends SsoShared, PlainOAuth {
  type: "oauth2";
  /** Where the profile holds each value: a name, or a dotted path. */
  fields: { id: string; email: string; emailVerified: string; name: string };
}

/** The one sign-in provider (D-194). Its `type` is also its id: `/api/auth/callback/<type>`. */
export type SsoSettings = OidcSettings | GitHubSettings | OAuth2Settings;

const GITHUB = {
  authorizeUrl: "https://github.com/login/oauth/authorize",
  tokenUrl: "https://github.com/login/oauth/access_token",
  profileUrl: "https://api.github.com/user",
  emailsUrl: "https://api.github.com/user/emails",
  scopes: ["user:email"],
  pkce: true,
};

export interface MailSettings {
  /** smtp:// or smtps://, user and password in the URL. Never log it: see redactSmtpUrl. */
  smtpUrl: string;
  /** An address, or `Name <address>`. */
  from: string;
}

export interface ExportSettings {
  /** How long an export is kept, in hours; never shorter than the signed-URL lifetime. */
  ttlHours: number;
  maxFeatures: number;
  maxBytes: number;
  timeoutSeconds: number;
}

export interface ProxySettings {
  /** Internal hosts and ranges the proxy may reach (KARTA_PROXY_ALLOW_PRIVATE). */
  allowPrivate: AllowPrivate;
  timeoutMs: number;
  maxBytes: number;
  /** Per upstream host. */
  maxInFlight: number;
  queue: number;
  queueTimeoutMs: number;
}

export interface HatchetSettings {
  token: string;
  /** gRPC address, e.g. localhost:7077 (host dev) or hatchet-lite:7077 (Compose). */
  hostPort: string;
  tlsStrategy: "tls" | "mtls" | "none";
  /** REST address for cancelling runs; defaults to the address in the token. */
  apiUrl: string | undefined;
}

/**
 * `sslmode=require` as PostgreSQL's own tools and the worker read it: encrypted, without a
 * check of who signed the certificate. node-postgres takes it for `verify-full`, which
 * refuses providers that sign their own, such as Amazon RDS (D-272).
 */
function standardSslMode(url: string): string {
  const query = new URL(url).searchParams;
  return query.get("sslmode") === "require" && !query.has("uselibpqcompat")
    ? `${url}&uselibpqcompat=true`
    : url;
}

const postgresUrl = z
  .string()
  .refine((v) => /^postgres(ql)?:\/\//.test(v) && URL.canParse(v), {
    message: "must be a postgres:// or postgresql:// URL",
    abort: true,
  })
  .transform(standardSslMode);

const httpUrl = z
  .string()
  .refine((v) => /^https?:\/\//.test(v) && URL.canParse(v), {
    message: "must be an http:// or https:// URL",
  })
  .transform((v) => v.replace(/\/+$/, ""));

const identifier = z
  .string()
  .regex(/^[a-z_][a-z0-9_]{0,62}$/, "must be a lower-case SQL identifier");

/** A base64 32-byte key, or unset. The value never appears in an error. */
/** A value of .env.example, which anyone can read. */
const isExample = (value: string) => /^\s*change-me/i.test(value);

/**
 * The example of .env.example is no key: it counts as unset, so that Karta starts on this
 * machine as it does without one. On a public address the start is refused (D-223).
 */
const secretsKey = z
  .string()
  .optional()
  .transform((v, ctx) => {
    if (!v || isExample(v)) return undefined;
    try {
      return parseSecretsKey(v);
    } catch (error) {
      ctx.addIssue({ code: "custom", message: (error as Error).message, input: undefined });
      return z.NEVER;
    }
  });

/** Empty counts as unset: Compose passes `${KARTA_SMTP_URL:-}`. */
const emptyAsUnset = (v: string | undefined) =>
  v === undefined || v.trim() === "" ? undefined : v;

/**
 * An smtp:// or smtps:// URL with a host. The messages never quote the value:
 * it holds the mail server's password.
 */
const smtpUrl = z
  .string()
  .optional()
  .transform(emptyAsUnset)
  .refine(
    (v) => {
      if (v === undefined) return true;
      if (!URL.canParse(v)) return false;
      const url = new URL(v);
      return (url.protocol === "smtp:" || url.protocol === "smtps:") && url.hostname !== "";
    },
    {
      message:
        "must be an smtp:// or smtps:// URL with a host, e.g. smtp://user:password@mail.example.org:587 (user and password URL-encoded)",
    },
  );

/** `address` or `Name <address>`. */
const MAIL_FROM = /^(?:[^<>]*\S\s*<[^\s<>@]+@[^\s<>@]+>|[^\s<>@]+@[^\s<>@]+)$/;

const mailFrom = z
  .string()
  .optional()
  .transform(emptyAsUnset)
  .refine((v) => v === undefined || MAIL_FROM.test(v.trim()), {
    message: 'must be an address or "Name <address>", e.g. "Karta <karta@example.org>"',
  });

/** The SMTP URL without its password, for logs and messages. */
export function redactSmtpUrl(value: string): string {
  if (!URL.canParse(value)) return "(an invalid URL)";
  const url = new URL(value);
  if (url.password) url.password = "***";
  return url.toString();
}

/** A setting of a task (packages/schemas/jobs/tasks.json has the defaults); empty counts as unset. */
const taskNumber = (min: number, max: number) =>
  z.preprocess(
    (v) => (v === "" ? undefined : v),
    z.coerce.number().int().min(min).max(max).optional(),
  );
const atOnce = taskNumber(1, 1000);
/** A week at most. */
const taskSeconds = taskNumber(60, 7 * 24 * 60 * 60);

const bool = z.enum(["true", "false", "1", "0"]).transform((v) => v === "true" || v === "1");

/**
 * This machine, as URL.hostname has it. Only it may be spoken to without TLS (secrets and
 * tokens travel there), or run with the secrets of .env.example.
 */
const isLocalhost = (host: string) =>
  host === "localhost" ||
  host.endsWith(".localhost") ||
  /^127(\.\d{1,3}){3}$/.test(host) ||
  host === "[::1]";

/** Which password of `.env` Compose puts in each address of the bundled database. */
const DATABASE_PASSWORDS: Record<string, string> = {
  KARTA_DATABASE_URL: "KARTA_APP_DB_PASSWORD",
  KARTA_LISTEN_DATABASE_URL: "KARTA_APP_DB_PASSWORD",
  KARTA_MIGRATION_DATABASE_URL: "KARTA_OWNER_DB_PASSWORD",
  KARTA_WORKER_DATABASE_URL: "KARTA_WORKER_DB_PASSWORD",
};

/** Whether the password in a database's address is one of the examples. */
function hasExamplePassword(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  let password = url.password;
  try {
    password = decodeURIComponent(password);
  } catch {
    // Not encoded properly: taken as it is.
  }
  return isExample(password) || isExample(url.searchParams.get("password") ?? "");
}

/**
 * Refuses the secrets of .env.example, which anyone can read, unless Karta is only for this
 * machine (D-223). It names the settings, never a value.
 */
function refuseExampleSecrets(env: Record<string, string | undefined>, publicAppUrl: string): void {
  if (isLocalhost(new URL(publicAppUrl).hostname)) return;
  const found = Object.entries(env).flatMap(([name, value]) => {
    if (!value || !/^(KARTA|HATCHET)_/.test(name)) return [];
    if (isExample(value)) return [name];
    if (!hasExamplePassword(value)) return [];
    const from = DATABASE_PASSWORDS[name];
    return [from ? `${name} (its password; with the bundled PostgreSQL, ${from})` : name];
  });
  if (found.length === 0) return;
  throw new Error(
    `karta-app does not start: these settings still have the value from .env.example, which anyone can read:\n${found.map((name) => `✖ ${name}`).join("\n")}\nThat is allowed only while KARTA_PUBLIC_APP_URL is an address of this machine, such as http://localhost. On a new installation, scripts/fill-secrets.sh sets them all. With data already: docs/operations.md, "Replace a secret" (D-223).`,
  );
}

/** An address of the sign-in provider (D-194). */
const ssoAddress = z
  .string()
  .optional()
  .transform((v) => emptyAsUnset(v)?.trim())
  .refine((v) => v === undefined || (URL.canParse(v) && /^https?:\/\//.test(v)), {
    message: 'must be an HTTPS address, e.g. "https://login.example.org/realms/main"',
  })
  .refine(
    (v) =>
      v === undefined ||
      !URL.canParse(v) ||
      new URL(v).protocol !== "http:" ||
      isLocalhost(new URL(v).hostname),
    { message: "must be HTTPS: only localhost may be plain HTTP (D-194)" },
  )
  .refine(
    (v) => v === undefined || !URL.canParse(v) || !(new URL(v).username || new URL(v).password),
    {
      message: "must not hold a user name or password",
    },
  );

/** Off or on, with an empty value as if it were not set. */
const ssoBool = (or: boolean) => z.preprocess((v) => (v === "" ? undefined : v), bool.default(or));

/** Where the provider's profile holds a value (D-194). */
const ssoField = z
  .string()
  .optional()
  .transform((v) => emptyAsUnset(v)?.trim())
  .refine((v) => v === undefined || /^[\w:-]+(\.[\w:-]+)*$/.test(v), {
    message: 'must be a field name or a dotted path, e.g. "id" or "user.id"',
  });

/** The settings that only some kinds of provider have (D-194). */
const SSO_ONLY: Record<string, readonly string[]> = {
  KARTA_SSO_ISSUER: ["oidc"],
  KARTA_SSO_AUTHORIZE_URL: ["oauth2"],
  KARTA_SSO_TOKEN_URL: ["oauth2"],
  KARTA_SSO_PROFILE_URL: ["oauth2"],
  KARTA_SSO_FIELD_ID: ["oauth2"],
  KARTA_SSO_FIELD_EMAIL: ["oauth2"],
  KARTA_SSO_FIELD_EMAIL_VERIFIED: ["oauth2"],
  KARTA_SSO_FIELD_NAME: ["oauth2"],
  KARTA_SSO_SCOPES: ["oidc", "oauth2"],
  // GitHub sends no groups, and says itself which addresses are verified.
  KARTA_SSO_ROLE_CLAIM: ["oidc", "oauth2"],
  KARTA_SSO_ROLE_MAP: ["oidc", "oauth2"],
  KARTA_SSO_TEAM_MAP: ["oidc", "oauth2"],
};

/** The provider's kind, and the settings that go with it. */
function checkSsoType(
  e: { KARTA_SSO_TYPE?: string | undefined } & Record<string, unknown>,
  ctx: z.RefinementCtx,
): void {
  const type = e.KARTA_SSO_TYPE;
  const problem = (name: string, message: string) =>
    ctx.addIssue({ code: "custom", path: [name], message });
  if (type === undefined) {
    const set = ["KARTA_SSO_CLIENT_ID", "KARTA_SSO_CLIENT_SECRET", ...Object.keys(SSO_ONLY)];
    // Their defaults may be passed on by Compose; anything else was meant.
    const meant =
      e.KARTA_SSO_NAME !== undefined ||
      e.KARTA_SSO_DEFAULT_ROLE !== undefined ||
      e.KARTA_SSO_TRUST_EMAIL === true ||
      e.KARTA_SSO_CREATE_USERS === true ||
      e.KARTA_SSO_PKCE === false;
    if (meant || set.some((name) => e[name] !== undefined)) {
      problem(
        "KARTA_SSO_TYPE",
        "set it to oidc, github or oauth2 to turn single sign-on on (D-194)",
      );
    }
    return;
  }
  const required = ["KARTA_SSO_CLIENT_ID", "KARTA_SSO_CLIENT_SECRET"];
  if (type === "oidc") required.push("KARTA_SSO_ISSUER");
  if (type === "oauth2") {
    required.push("KARTA_SSO_AUTHORIZE_URL", "KARTA_SSO_TOKEN_URL", "KARTA_SSO_PROFILE_URL");
  }
  for (const name of required) {
    if (e[name] === undefined) problem(name, `is required with KARTA_SSO_TYPE=${type} (D-194)`);
  }
  for (const [name, types] of Object.entries(SSO_ONLY)) {
    if (e[name] !== undefined && !types.includes(type)) {
      problem(name, `does not go with KARTA_SSO_TYPE=${type}, only with ${types.join(" or ")}`);
    }
  }
  if (e.KARTA_SSO_PKCE === false && type !== "oauth2") {
    problem("KARTA_SSO_PKCE", "can be turned off only with KARTA_SSO_TYPE=oauth2");
  }
  if (e.KARTA_SSO_TRUST_EMAIL === true && type === "github") {
    problem("KARTA_SSO_TRUST_EMAIL", "does not go with github, which says what is verified");
  }
  const scopes = e.KARTA_SSO_SCOPES as string[] | undefined;
  if (type === "oidc" && scopes && !scopes.includes("openid")) {
    problem("KARTA_SSO_SCOPES", 'must include "openid"');
  }
}

const EnvSchema = z
  .object({
    KARTA_SERVER_ROLE: z
      .string()
      .default("all")
      .transform((v, ctx) => {
        try {
          return parseServerRoles(v);
        } catch (error) {
          ctx.addIssue({ code: "custom", message: (error as Error).message });
          return z.NEVER;
        }
      }),
    KARTA_HOST: z.string().min(1).default("127.0.0.1"),
    KARTA_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    KARTA_PUBLIC_APP_URL: httpUrl,
    KARTA_PUBLIC_STORAGE_URL: httpUrl,
    KARTA_DATABASE_URL: postgresUrl,
    KARTA_MIGRATION_DATABASE_URL: postgresUrl.optional(),
    // LISTEN needs a direct connection, never a transaction-mode pooler.
    KARTA_LISTEN_DATABASE_URL: postgresUrl.optional(),
    KARTA_CATALOG_TTL_SECONDS: z.coerce.number().int().min(1).max(3600).default(60),
    KARTA_DB_STATEMENT_TIMEOUT: z
      .string()
      .regex(/^\d+(ms|s|min)?$/, 'must look like "30s", "500ms" or "2min"')
      .default("30s"),
    // Connections of the pool; the LISTEN and maintenance connections are beside it (D-210).
    KARTA_DB_POOL_MAX: z.coerce.number().int().min(2).max(500).default(10),
    KARTA_PUBLIC_QUERY_TIMEOUT_SECONDS: z.coerce.number().int().min(1).max(300).default(15),
    KARTA_DATA_SCHEMA: identifier.default("karta_data"),
    KARTA_STORAGE_ENDPOINT: httpUrl,
    KARTA_STORAGE_BUCKET: z.string().min(3),
    KARTA_STORAGE_PREFIX: z
      .string()
      .default("")
      .refine((v) => !v.startsWith("/"), { message: 'must not start with "/"' })
      .transform((v) => (v === "" || v.endsWith("/") ? v : `${v}/`)),
    KARTA_STORAGE_REGION: z.string().min(1).default("us-east-1"),
    KARTA_STORAGE_ACCESS_KEY: z.string().min(1),
    KARTA_STORAGE_SECRET_KEY: z.string().min(1),
    KARTA_BASEMAP_SEED_FILE: z.string().min(1).optional(),
    KARTA_GLYPHS_DIR: z.string().min(1).optional(),
    KARTA_WEB_DIST: z.string().min(1).optional(),
    KARTA_MIGRATE_ON_START: bool.default(true),
    KARTA_AUTH_SECRET: z
      .string()
      .min(32, "must be at least 32 characters (e.g. openssl rand -base64 32)"),
    KARTA_TILE_TOKEN_SECRET: z
      .string()
      .min(32, "must be at least 32 characters (e.g. openssl rand -base64 32)"),
    KARTA_TILE_TOKEN_PREVIOUS_SECRET: z.string().min(32).optional(),
    KARTA_TILE_TOKEN_TTL_SECONDS: z.coerce.number().int().min(30).max(3600).default(300),
    KARTA_OUTBOUND_ALLOW_PRIVATE: bool.default(false),
    // D-135. Empty counts as unset: Compose passes `${KARTA_GEOCODER_URL:-}`.
    KARTA_GEOCODER_URL: z
      .string()
      .optional()
      .transform((v) => (v?.trim() ? v.trim() : undefined))
      .refine((v) => v === undefined || /^https?:\/\/[^/?#\s]/.test(v), {
        message: "must be an http(s) URL",
      })
      .refine((v) => v === undefined || v.includes("{query}"), {
        message: "must contain {query}, where the search text goes",
      }),
    KARTA_ADMIN_EMAIL: z.email().optional(),
    KARTA_ADMIN_PASSWORD: z.string().min(12, "must be at least 12 characters").optional(),
    // The first admin must choose their own password at their first sign-in (D-259).
    KARTA_ADMIN_PASSWORD_TEMPORARY: bool.default(false),
    // Empty counts as unset: Compose passes `${HATCHET_CLIENT_TOKEN:-}`.
    HATCHET_CLIENT_TOKEN: z
      .string()
      .optional()
      .transform((v) => v || undefined),
    HATCHET_CLIENT_HOST_PORT: z
      .string()
      .regex(/^[^\s/:]+:\d{1,5}$/, 'must look like "host:port", e.g. "localhost:7077"')
      .optional(),
    HATCHET_CLIENT_TLS_STRATEGY: z.enum(["tls", "mtls", "none"]).default("tls"),
    // Hatchet's REST API (cancelling runs); the worker reads the same name.
    HATCHET_CLIENT_SERVER_URL: httpUrl.optional(),
    // 2 GiB by default (D-060).
    KARTA_UPLOAD_MAX_BYTES: z.coerce
      .number()
      .int()
      .min(1)
      .max(5 * 1024 ** 4)
      .default(2 * 1024 ** 3),
    // Unset by default: no limit (D-196). Compose passes an empty string for unset.
    KARTA_USER_STORAGE_MAX_BYTES: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.coerce
        .number()
        .int()
        .min(1)
        .max(2 ** 50)
        .optional(),
    ),
    // The same for the whole installation, admins too (D-263). Unset: no limit.
    KARTA_STORAGE_MAX_BYTES: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.coerce
        .number()
        .int()
        .min(1)
        .max(2 ** 50)
        .optional(),
    ),
    // The worker's setting, in its form: <n>s, <n>m, <n>h, <n>d or seconds; 24 hours by
    // default. The worker checks that it is long enough; here it only delays a delete (D-258).
    KARTA_BUILD_GRACE_PERIOD: z
      .string()
      .trim()
      .regex(/^\d+\s*[smhd]?$/, 'must be like "24h", "30m", "2d" or a number of seconds')
      .default("24h")
      .transform((v) => {
        const unit = { s: 1, m: 60, h: 3600, d: 86_400 }[v.at(-1) as "s" | "m" | "h" | "d"] ?? 1;
        return Number.parseInt(v, 10) * unit;
      }),
    // Unset or 0 by default: kept for ever (D-258). Compose passes an empty string for unset.
    KARTA_UNUSED_UPLOAD_DAYS: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.coerce.number().int().min(0).max(36_500).optional(),
    ),
    // The worker's settings of the same names: who adds a run to the queue says how many
    // may run at once, and for how long.
    KARTA_USER_LOAD_CONCURRENCY: atOnce,
    KARTA_EXPORT_CONCURRENCY: atOnce,
    KARTA_INGEST_TIMEOUT_SECONDS: taskSeconds,
    KARTA_BUILD_TIMEOUT_SECONDS: taskSeconds,
    KARTA_RECIPE_TIMEOUT_SECONDS: taskSeconds,
    KARTA_USER_UNFINISHED_LOADS: z.coerce.number().int().min(1).max(100_000).default(100),
    // 20 MB and 20 files by default (D-186). The worker reads a file whole.
    KARTA_ATTACHMENT_MAX_BYTES: z.coerce
      .number()
      .int()
      .min(1)
      .max(200 * 1024 ** 2)
      .default(20 * 1024 ** 2),
    KARTA_ATTACHMENTS_PER_FEATURE: z.coerce.number().int().min(1).max(200).default(20),
    // 30 minutes by default, 12 hours at most: an upload pending for a day is
    // aborted as abandoned (D-155, D-176).
    KARTA_SCHEDULE_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .min(1000)
      .max(12 * 60 * 60_000)
      .default(30 * 60_000),
    // 5 minutes by default (D-080). The worker's grace period must not be shorter.
    KARTA_SIGNED_URL_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(300),
    // 64 MiB by default (D-079).
    KARTA_PMTILES_CACHE_BYTES: z.coerce
      .number()
      .int()
      .min(1024 * 1024)
      .max(2 ** 40)
      .default(64 * 1024 ** 2),
    // Comma-separated EPSG codes, bare or as EPSG:<n> (D-088).
    KARTA_FEATURES_EXTRA_CRS: z
      .string()
      .default("")
      .transform((v, ctx) => {
        try {
          return parseExtraCrsList(v);
        } catch (error) {
          ctx.addIssue({ code: "custom", message: (error as Error).message });
          return z.NEVER;
        }
      }),
    KARTA_FEATURES_MAX_LIMIT: z.coerce.number().int().min(1).max(100_000).default(10_000),
    // Largest table whose unindexed columns can be sorted (D-164); 0: indexed columns only.
    KARTA_SORT_MAX_ROWS: z.coerce.number().int().min(0).default(500_000),
    KARTA_TOTALS_TIMEOUT_SECONDS: z.coerce.number().int().min(1).max(60).default(3),
    // Proxy secrets (D-093). Empty counts as unset.
    KARTA_SECRETS_KEY: secretsKey,
    KARTA_SECRETS_PREVIOUS_KEY: secretsKey,
    // Host names and CIDR ranges, comma- or space-separated (D-094).
    KARTA_PROXY_ALLOW_PRIVATE: z
      .string()
      .default("")
      .transform((v, ctx) => {
        try {
          return parseAllowPrivate(v);
        } catch (error) {
          ctx.addIssue({ code: "custom", message: (error as Error).message });
          return z.NEVER;
        }
      }),
    // D-092: 10 s, 8 MiB, 16 in flight per host, then 64 waiting up to 2 s.
    KARTA_PROXY_TIMEOUT_MS: z.coerce.number().int().min(100).max(120_000).default(10_000),
    KARTA_PROXY_MAX_BYTES: z.coerce
      .number()
      .int()
      .min(1024)
      .max(1024 ** 3)
      .default(8 * 1024 ** 2),
    KARTA_PROXY_MAX_IN_FLIGHT: z.coerce.number().int().min(1).max(1024).default(16),
    KARTA_PROXY_QUEUE: z.coerce.number().int().min(0).max(100_000).default(64),
    KARTA_PROXY_QUEUE_TIMEOUT_MS: z.coerce.number().int().min(0).max(60_000).default(2_000),
    // Exports (D-100): a week, a million features, 2 GiB, an hour.
    KARTA_EXPORT_TTL_HOURS: z.coerce
      .number()
      .int()
      .min(1)
      .max(24 * 365)
      .default(168),
    KARTA_EXPORT_MAX_FEATURES: z.coerce.number().int().min(1).max(1e12).default(1_000_000),
    KARTA_EXPORT_MAX_BYTES: z.coerce
      .number()
      .int()
      .min(1024)
      .max(2 ** 50)
      .default(2 * 1024 ** 3),
    KARTA_EXPORT_TIMEOUT_SECONDS: z.coerce.number().int().min(10).max(86_400).default(3600),
    // Email (D-120): both or neither.
    KARTA_SMTP_URL: smtpUrl,
    KARTA_MAIL_FROM: mailFrom,
    // Only behind a proxy that sets X-Forwarded-For (D-121).
    // D-183. Empty counts as unset. The messages never quote the value.
    KARTA_METRICS_TOKEN: z
      .string()
      .optional()
      .transform((v) => emptyAsUnset(v)?.trim())
      .refine((v) => v === undefined || v.length >= 16, {
        message: "must be at least 16 characters (e.g. openssl rand -hex 32)",
      })
      .refine((v) => v === undefined || /^[\x21-\x7e]+$/.test(v), {
        message: "must be printable ASCII without spaces: it travels in a header",
      }),
    KARTA_TRUST_PROXY: bool.default(false),
    // Single sign-on (D-137, D-194). Which settings go with which type is checked below.
    KARTA_SSO_TYPE: z
      .string()
      .optional()
      .transform((v) => emptyAsUnset(v)?.trim().toLowerCase())
      .pipe(
        z
          .enum(["oidc", "github", "oauth2"], { message: "must be oidc, github or oauth2 (D-194)" })
          .optional(),
      ),
    KARTA_SSO_ISSUER: ssoAddress,
    KARTA_SSO_AUTHORIZE_URL: ssoAddress,
    KARTA_SSO_TOKEN_URL: ssoAddress,
    KARTA_SSO_PROFILE_URL: ssoAddress,
    KARTA_SSO_FIELD_ID: ssoField,
    KARTA_SSO_FIELD_EMAIL: ssoField,
    KARTA_SSO_FIELD_EMAIL_VERIFIED: ssoField,
    KARTA_SSO_FIELD_NAME: ssoField,
    KARTA_SSO_PKCE: ssoBool(true),
    KARTA_SSO_CLIENT_ID: z.string().optional().transform(emptyAsUnset),
    KARTA_SSO_CLIENT_SECRET: z.string().optional().transform(emptyAsUnset),
    KARTA_SSO_NAME: z
      .string()
      .optional()
      .transform((v) => emptyAsUnset(v)?.trim())
      .refine((v) => v === undefined || v.length <= 60, {
        message: "must be at most 60 characters",
      }),
    KARTA_SSO_SCOPES: z
      .string()
      .optional()
      .transform((v) =>
        emptyAsUnset(v)
          ?.split(/[\s,]+/)
          .filter(Boolean),
      ),
    KARTA_SSO_TRUST_EMAIL: ssoBool(false),
    KARTA_SSO_CREATE_USERS: ssoBool(false),
    KARTA_SSO_NEW_USER_TEAM: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.enum(["none", "personal"]).default("none"),
    ),
    KARTA_SSO_NEW_USER_TEAM_PUBLIC: ssoBool(false),
    KARTA_PERSONAL_MAP_NOTE: z
      .string()
      .max(200)
      .optional()
      .transform((v) => emptyAsUnset(v)?.trim()),
    KARTA_SSO_DEFAULT_ROLE: z
      .string()
      .optional()
      .transform((v, ctx) => {
        const text = emptyAsUnset(v)?.trim();
        if (!text) return undefined;
        const role = roleNamed(text);
        if (role === undefined || role === "admin") {
          ctx.addIssue({
            code: "custom",
            message:
              role === "admin"
                ? "cannot be admin: map a group to it in KARTA_SSO_ROLE_MAP instead (D-167)"
                : `"${text}" is not a role: use publisher, editor or viewer. For a team, use KARTA_SSO_TEAM_MAP (D-167)`,
          });
          return z.NEVER;
        }
        return role;
      }),
    KARTA_SSO_ROLE_CLAIM: z
      .string()
      .optional()
      .transform((v) => emptyAsUnset(v)?.trim())
      .refine((v) => v === undefined || /^[\w:-]+(\.[\w:-]+)*$/.test(v), {
        message: 'must be a claim name or a dotted path, e.g. "groups" or "realm_access.roles"',
      }),
    KARTA_SSO_ROLE_MAP: z
      .string()
      .optional()
      .transform((v, ctx) => {
        const text = emptyAsUnset(v);
        if (text === undefined) return undefined;
        try {
          return parseRoleMap(text);
        } catch (error) {
          ctx.addIssue({ code: "custom", message: (error as Error).message });
          return z.NEVER;
        }
      }),
    KARTA_SSO_TEAM_MAP: z
      .string()
      .optional()
      .transform((v, ctx) => {
        const text = emptyAsUnset(v);
        if (text === undefined) return undefined;
        try {
          return parseTeamMap(text);
        } catch (error) {
          ctx.addIssue({ code: "custom", message: (error as Error).message });
          return z.NEVER;
        }
      }),
  })
  .refine((e) => e.KARTA_EXPORT_TTL_HOURS * 3600 >= e.KARTA_SIGNED_URL_TTL_SECONDS, {
    message: "must not be shorter than KARTA_SIGNED_URL_TTL_SECONDS (D-100)",
    path: ["KARTA_EXPORT_TTL_HOURS"],
  })
  .refine((e) => (e.KARTA_ADMIN_EMAIL === undefined) === (e.KARTA_ADMIN_PASSWORD === undefined), {
    message: "set both KARTA_ADMIN_EMAIL and KARTA_ADMIN_PASSWORD, or neither",
    path: ["KARTA_ADMIN_PASSWORD"],
  })
  .refine((e) => (e.KARTA_SMTP_URL === undefined) === (e.KARTA_MAIL_FROM === undefined), {
    message: "set both KARTA_SMTP_URL and KARTA_MAIL_FROM to send email, or neither (D-120)",
    path: ["KARTA_MAIL_FROM"],
  })
  .refine(
    (e) => !new URL(e.KARTA_PUBLIC_STORAGE_URL).hostname.startsWith(`${e.KARTA_STORAGE_BUCKET}.s3`),
    {
      message:
        "leave the bucket out: Karta adds it after the host, so for AWS this is https://s3.<region>.amazonaws.com (D-271)",
      path: ["KARTA_PUBLIC_STORAGE_URL"],
    },
  )
  .superRefine(checkSsoType)
  .refine(
    (e) =>
      (e.KARTA_SSO_ROLE_CLAIM === undefined) ===
      (e.KARTA_SSO_ROLE_MAP === undefined && e.KARTA_SSO_TEAM_MAP === undefined),
    {
      message:
        "names the groups for KARTA_SSO_ROLE_MAP and KARTA_SSO_TEAM_MAP: set it with one of them or both, or set none (D-167)",
      path: ["KARTA_SSO_ROLE_CLAIM"],
    },
  )
  .refine(
    (e) =>
      !e.KARTA_SSO_CREATE_USERS ||
      e.KARTA_SSO_DEFAULT_ROLE !== undefined ||
      e.KARTA_SSO_ROLE_MAP !== undefined,
    {
      message:
        "needs KARTA_SSO_DEFAULT_ROLE or KARTA_SSO_ROLE_MAP, so a new user gets a role (D-137)",
      path: ["KARTA_SSO_CREATE_USERS"],
    },
  )
  .refine(
    (e) =>
      e.KARTA_SSO_NEW_USER_TEAM !== "personal" || (e.KARTA_SSO_TYPE && e.KARTA_SSO_CREATE_USERS),
    {
      message: "is for accounts that sign-in makes: it needs KARTA_SSO_CREATE_USERS=true (D-195)",
      path: ["KARTA_SSO_NEW_USER_TEAM"],
    },
  )
  .refine((e) => !e.KARTA_SSO_NEW_USER_TEAM_PUBLIC || e.KARTA_SSO_NEW_USER_TEAM === "personal", {
    message: "is for people's own teams: it needs KARTA_SSO_NEW_USER_TEAM=personal (D-208)",
    path: ["KARTA_SSO_NEW_USER_TEAM_PUBLIC"],
  });

/** The role with this name, regardless of case; undefined when it is none of the four (D-165). */
function roleNamed(name: string): UserRole | undefined {
  return USER_ROLES.find((role) => role === name.trim().toLowerCase());
}

/** A JSON object from group to a name, in order. */
function parseGroupMap(text: string, what: string, example: string): [string, string][] {
  const wrong = `must be a JSON object from group to ${what}, e.g. ${example}`;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(wrong);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(wrong);
  const entries = Object.entries(value);
  if (entries.length === 0) throw new Error("must map at least one group");
  return entries.map(([group, name]) => {
    if (group.trim() === "" || typeof name !== "string" || name.trim() === "") {
      throw new Error(`maps "${group}" to something other than a ${what}`);
    }
    return [group, name.trim()];
  });
}

/**
 * KARTA_SSO_ROLE_MAP: a JSON object from group to one of the four roles, in
 * order; the first group a user has wins (D-167). A name that is no role stops
 * the start, instead of refusing people at sign-in.
 */
export function parseRoleMap(text: string): [string, UserRole][] {
  return parseGroupMap(text, "role", '{"gis-team":"editor"}').map(([group, name]) => {
    const role = roleNamed(name);
    if (role === undefined) {
      throw new Error(
        `maps "${group}" to "${name}", which is not a role: use ${USER_ROLES.join(", ")}. For a team, use KARTA_SSO_TEAM_MAP (D-167)`,
      );
    }
    return [group, role];
  });
}

/** KARTA_SSO_TEAM_MAP: a JSON object from group to team name; every group a user has counts (D-167). */
export function parseTeamMap(text: string): [string, string][] {
  return parseGroupMap(text, "team name", '{"gis-team":"Forestry"}');
}

/** Reads the configuration from the environment; throws one error listing every problem. */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
  }
  const e = parsed.data;
  refuseExampleSecrets(env, e.KARTA_PUBLIC_APP_URL);
  return {
    serverRole: e.KARTA_SERVER_ROLE,
    host: e.KARTA_HOST,
    port: e.KARTA_PORT,
    publicAppUrl: e.KARTA_PUBLIC_APP_URL,
    publicStorageUrl: e.KARTA_PUBLIC_STORAGE_URL,
    databaseUrl: e.KARTA_DATABASE_URL,
    migrationDatabaseUrl: e.KARTA_MIGRATION_DATABASE_URL ?? e.KARTA_DATABASE_URL,
    statementTimeout: e.KARTA_DB_STATEMENT_TIMEOUT,
    databasePoolMax: e.KARTA_DB_POOL_MAX,
    publicQueryTimeoutMs: e.KARTA_PUBLIC_QUERY_TIMEOUT_SECONDS * 1000,
    dataSchema: e.KARTA_DATA_SCHEMA,
    storage: {
      endpoint: e.KARTA_STORAGE_ENDPOINT,
      bucket: e.KARTA_STORAGE_BUCKET,
      prefix: e.KARTA_STORAGE_PREFIX,
      region: e.KARTA_STORAGE_REGION,
      accessKey: e.KARTA_STORAGE_ACCESS_KEY,
      secretKey: e.KARTA_STORAGE_SECRET_KEY,
    },
    basemapSeedFile: e.KARTA_BASEMAP_SEED_FILE,
    glyphsDir: e.KARTA_GLYPHS_DIR,
    webDist: e.KARTA_WEB_DIST,
    migrateOnStart: e.KARTA_MIGRATE_ON_START,
    listenDatabaseUrl: e.KARTA_LISTEN_DATABASE_URL ?? e.KARTA_DATABASE_URL,
    catalogTtlMs: e.KARTA_CATALOG_TTL_SECONDS * 1000,
    tileTokens: {
      secret: e.KARTA_TILE_TOKEN_SECRET,
      previousSecret: e.KARTA_TILE_TOKEN_PREVIOUS_SECRET,
      ttlSeconds: e.KARTA_TILE_TOKEN_TTL_SECONDS,
    },
    outboundAllowPrivate: e.KARTA_OUTBOUND_ALLOW_PRIVATE,
    geocoderUrl: e.KARTA_GEOCODER_URL,
    personalMapNote: e.KARTA_PERSONAL_MAP_NOTE,
    authSecret: e.KARTA_AUTH_SECRET,
    firstAdmin:
      e.KARTA_ADMIN_EMAIL && e.KARTA_ADMIN_PASSWORD
        ? {
            email: e.KARTA_ADMIN_EMAIL.toLowerCase(),
            password: e.KARTA_ADMIN_PASSWORD,
            temporary: e.KARTA_ADMIN_PASSWORD_TEMPORARY,
          }
        : undefined,
    hatchet:
      e.KARTA_SERVER_ROLE.background && e.HATCHET_CLIENT_TOKEN && e.HATCHET_CLIENT_HOST_PORT
        ? {
            token: e.HATCHET_CLIENT_TOKEN,
            hostPort: e.HATCHET_CLIENT_HOST_PORT,
            tlsStrategy: e.HATCHET_CLIENT_TLS_STRATEGY,
            apiUrl: e.HATCHET_CLIENT_SERVER_URL,
          }
        : undefined,
    tasks: tasksWith(e),
    uploadMaxBytes: e.KARTA_UPLOAD_MAX_BYTES,
    userStorageMaxBytes: e.KARTA_USER_STORAGE_MAX_BYTES,
    storageMaxBytes: e.KARTA_STORAGE_MAX_BYTES,
    buildGraceSeconds: e.KARTA_BUILD_GRACE_PERIOD,
    unusedUploadDays: e.KARTA_UNUSED_UPLOAD_DAYS || undefined,
    userUnfinishedLoads: e.KARTA_USER_UNFINISHED_LOADS,
    attachments: {
      maxBytes: e.KARTA_ATTACHMENT_MAX_BYTES,
      perFeature: e.KARTA_ATTACHMENTS_PER_FEATURE,
    },
    scheduleTimeoutMs: e.KARTA_SCHEDULE_TIMEOUT_MS,
    signedUrlTtlSeconds: e.KARTA_SIGNED_URL_TTL_SECONDS,
    pmtilesCacheBytes: e.KARTA_PMTILES_CACHE_BYTES,
    featuresExtraCrs: e.KARTA_FEATURES_EXTRA_CRS,
    featuresMaxLimit: e.KARTA_FEATURES_MAX_LIMIT,
    sortMaxRows: e.KARTA_SORT_MAX_ROWS,
    totalsTimeoutSeconds: e.KARTA_TOTALS_TIMEOUT_SECONDS,
    secrets: { key: e.KARTA_SECRETS_KEY, previousKey: e.KARTA_SECRETS_PREVIOUS_KEY },
    proxy: {
      allowPrivate: e.KARTA_PROXY_ALLOW_PRIVATE,
      timeoutMs: e.KARTA_PROXY_TIMEOUT_MS,
      maxBytes: e.KARTA_PROXY_MAX_BYTES,
      maxInFlight: e.KARTA_PROXY_MAX_IN_FLIGHT,
      queue: e.KARTA_PROXY_QUEUE,
      queueTimeoutMs: e.KARTA_PROXY_QUEUE_TIMEOUT_MS,
    },
    exports: {
      ttlHours: e.KARTA_EXPORT_TTL_HOURS,
      maxFeatures: e.KARTA_EXPORT_MAX_FEATURES,
      maxBytes: e.KARTA_EXPORT_MAX_BYTES,
      timeoutSeconds: e.KARTA_EXPORT_TIMEOUT_SECONDS,
    },
    mail:
      e.KARTA_SMTP_URL && e.KARTA_MAIL_FROM
        ? { smtpUrl: e.KARTA_SMTP_URL, from: e.KARTA_MAIL_FROM.trim() }
        : undefined,
    metricsToken: e.KARTA_METRICS_TOKEN,
    trustProxy: e.KARTA_TRUST_PROXY,
    sso: ssoSettings(e),
  };
}

function ssoSettings(e: z.output<typeof EnvSchema>): SsoSettings | undefined {
  const type = e.KARTA_SSO_TYPE;
  if (!type || !e.KARTA_SSO_CLIENT_ID || !e.KARTA_SSO_CLIENT_SECRET) return undefined;
  const claim = e.KARTA_SSO_ROLE_CLAIM;
  const shared = {
    clientId: e.KARTA_SSO_CLIENT_ID,
    clientSecret: e.KARTA_SSO_CLIENT_SECRET,
    name: e.KARTA_SSO_NAME ?? (type === "github" ? "GitHub" : "single sign-on"),
    trustEmail: e.KARTA_SSO_TRUST_EMAIL,
    createUsers: e.KARTA_SSO_CREATE_USERS,
    personalTeams: e.KARTA_SSO_NEW_USER_TEAM === "personal",
    personalTeamsPublic: e.KARTA_SSO_NEW_USER_TEAM_PUBLIC,
    defaultRole: e.KARTA_SSO_DEFAULT_ROLE,
    roleMapping: claim && e.KARTA_SSO_ROLE_MAP ? { claim, map: e.KARTA_SSO_ROLE_MAP } : undefined,
    teamMapping: claim && e.KARTA_SSO_TEAM_MAP ? { claim, map: e.KARTA_SSO_TEAM_MAP } : undefined,
  };
  if (type === "github") return { type, ...GITHUB, ...shared };
  if (type === "oidc") {
    return {
      type,
      issuer: (e.KARTA_SSO_ISSUER ?? "").replace(/\/+$/, ""),
      scopes: e.KARTA_SSO_SCOPES ?? ["openid", "email", "profile"],
      ...shared,
    };
  }
  return {
    type,
    authorizeUrl: e.KARTA_SSO_AUTHORIZE_URL ?? "",
    tokenUrl: e.KARTA_SSO_TOKEN_URL ?? "",
    profileUrl: e.KARTA_SSO_PROFILE_URL ?? "",
    scopes: e.KARTA_SSO_SCOPES ?? [],
    pkce: e.KARTA_SSO_PKCE,
    fields: {
      id: e.KARTA_SSO_FIELD_ID ?? "id",
      email: e.KARTA_SSO_FIELD_EMAIL ?? "email",
      emailVerified: e.KARTA_SSO_FIELD_EMAIL_VERIFIED ?? "email_verified",
      name: e.KARTA_SSO_FIELD_NAME ?? "name",
    },
    ...shared,
  };
}
