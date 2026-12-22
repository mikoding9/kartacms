import { z } from "zod";
import { parseExtraCrsList } from "./data/crs.js";
import { type AllowPrivate, parseAllowPrivate } from "./net/addresses.js";
import { parseSecretsKey } from "./secrets.js";

/** Which route groups this process serves (the role flag, D-053). */
export type ServerRole = "all" | "api" | "tiles";

export interface Config {
  serverRole: ServerRole;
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
  /** Signs session cookies (better-auth). */
  authSecret: string;
  /** First admin, created at start only if no user exists (D-045). */
  firstAdmin: { email: string; password: string } | undefined;
  /** Hatchet client settings (D-061); undefined for the tiles role, which starts no jobs. */
  hatchet: HatchetSettings | undefined;
  /** Largest file a browser may upload, in bytes (D-060). */
  uploadMaxBytes: number;
  /** Lifetime of the signed URLs the build redirect answers with (D-080). */
  signedUrlTtlSeconds: number;
  /** Bound of the in-memory PMTiles header and directory cache, in bytes (D-079). */
  pmtilesCacheBytes: number;
  /** OGC API Features (D-088): EPSG codes offered besides the defaults, checked against spatial_ref_sys at start. */
  featuresExtraCrs: number[];
  /** Largest `limit` of an items request; a larger one is cut to it. */
  featuresMaxLimit: number;
  /** Proxy secrets (D-093): 32-byte keys; without `key` no secret can be stored. */
  secrets: { key: Buffer | undefined; previousKey: Buffer | undefined };
  /** The remote-layer proxy and its probes (D-092, D-094). */
  proxy: ProxySettings;
  /** Exports (D-100). The worker reads the timeout and its own concurrency. */
  exports: ExportSettings;
  /** Outgoing email (D-120); undefined: email is off. */
  mail: MailSettings | undefined;
  /** The client address is the last X-Forwarded-For entry (D-121): only behind a proxy. */
  trustProxy: boolean;
}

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

const postgresUrl = z.string().refine((v) => /^postgres(ql)?:\/\//.test(v) && URL.canParse(v), {
  message: "must be a postgres:// or postgresql:// URL",
});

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
const secretsKey = z
  .string()
  .optional()
  .transform((v, ctx) => {
    if (!v) return undefined;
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

const bool = z.enum(["true", "false", "1", "0"]).transform((v) => v === "true" || v === "1");

const EnvSchema = z
  .object({
    KARTA_SERVER_ROLE: z.enum(["all", "api", "tiles"]).default("all"),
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
    HATCHET_CLIENT_API_URL: httpUrl.optional(),
    // 2 GiB by default (D-060).
    KARTA_UPLOAD_MAX_BYTES: z.coerce
      .number()
      .int()
      .min(1)
      .max(5 * 1024 ** 4)
      .default(2 * 1024 ** 3),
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
    KARTA_TRUST_PROXY: bool.default(false),
  })
  .refine((e) => e.KARTA_EXPORT_TTL_HOURS * 3600 >= e.KARTA_SIGNED_URL_TTL_SECONDS, {
    message: "must not be shorter than KARTA_SIGNED_URL_TTL_SECONDS (D-100)",
    path: ["KARTA_EXPORT_TTL_HOURS"],
  })
  .refine((e) => e.KARTA_SERVER_ROLE === "tiles" || e.HATCHET_CLIENT_TOKEN !== undefined, {
    message: "is required for the api and all roles (deploy/hatchet/create-token.sh makes one)",
    path: ["HATCHET_CLIENT_TOKEN"],
  })
  .refine((e) => e.KARTA_SERVER_ROLE === "tiles" || e.HATCHET_CLIENT_HOST_PORT !== undefined, {
    message: 'is required for the api and all roles, e.g. "localhost:7077"',
    path: ["HATCHET_CLIENT_HOST_PORT"],
  })
  .refine((e) => (e.KARTA_ADMIN_EMAIL === undefined) === (e.KARTA_ADMIN_PASSWORD === undefined), {
    message: "set both KARTA_ADMIN_EMAIL and KARTA_ADMIN_PASSWORD, or neither",
    path: ["KARTA_ADMIN_PASSWORD"],
  })
  .refine((e) => (e.KARTA_SMTP_URL === undefined) === (e.KARTA_MAIL_FROM === undefined), {
    message: "set both KARTA_SMTP_URL and KARTA_MAIL_FROM to send email, or neither (D-120)",
    path: ["KARTA_MAIL_FROM"],
  });

/** Reads the configuration from the environment; throws one error listing every problem. */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
  }
  const e = parsed.data;
  return {
    serverRole: e.KARTA_SERVER_ROLE,
    host: e.KARTA_HOST,
    port: e.KARTA_PORT,
    publicAppUrl: e.KARTA_PUBLIC_APP_URL,
    publicStorageUrl: e.KARTA_PUBLIC_STORAGE_URL,
    databaseUrl: e.KARTA_DATABASE_URL,
    migrationDatabaseUrl: e.KARTA_MIGRATION_DATABASE_URL ?? e.KARTA_DATABASE_URL,
    statementTimeout: e.KARTA_DB_STATEMENT_TIMEOUT,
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
    authSecret: e.KARTA_AUTH_SECRET,
    firstAdmin:
      e.KARTA_ADMIN_EMAIL && e.KARTA_ADMIN_PASSWORD
        ? { email: e.KARTA_ADMIN_EMAIL.toLowerCase(), password: e.KARTA_ADMIN_PASSWORD }
        : undefined,
    hatchet:
      e.KARTA_SERVER_ROLE !== "tiles" && e.HATCHET_CLIENT_TOKEN && e.HATCHET_CLIENT_HOST_PORT
        ? {
            token: e.HATCHET_CLIENT_TOKEN,
            hostPort: e.HATCHET_CLIENT_HOST_PORT,
            tlsStrategy: e.HATCHET_CLIENT_TLS_STRATEGY,
            apiUrl: e.HATCHET_CLIENT_API_URL,
          }
        : undefined,
    uploadMaxBytes: e.KARTA_UPLOAD_MAX_BYTES,
    signedUrlTtlSeconds: e.KARTA_SIGNED_URL_TTL_SECONDS,
    pmtilesCacheBytes: e.KARTA_PMTILES_CACHE_BYTES,
    featuresExtraCrs: e.KARTA_FEATURES_EXTRA_CRS,
    featuresMaxLimit: e.KARTA_FEATURES_MAX_LIMIT,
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
    trustProxy: e.KARTA_TRUST_PROXY,
  };
}
