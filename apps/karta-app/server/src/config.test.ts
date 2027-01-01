import { readFileSync } from "node:fs";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { loadConfig, redactSmtpUrl } from "./config.js";

const base = {
  KARTA_PUBLIC_APP_URL: "http://localhost:5173/",
  KARTA_PUBLIC_STORAGE_URL: "http://localhost:9000",
  KARTA_DATABASE_URL: "postgresql://karta_app:pw@127.0.0.1:5432/karta",
  KARTA_STORAGE_ENDPOINT: "http://127.0.0.1:9000",
  KARTA_STORAGE_BUCKET: "karta",
  KARTA_STORAGE_ACCESS_KEY: "key",
  KARTA_STORAGE_SECRET_KEY: "secret",
  KARTA_AUTH_SECRET: "a-test-secret-that-is-long-enough-1234",
  KARTA_TILE_TOKEN_SECRET: "a-tile-token-secret-that-is-long-enough",
  HATCHET_CLIENT_TOKEN: "a.hatchet.token",
  HATCHET_CLIENT_HOST_PORT: "localhost:7077",
};

describe("loadConfig", () => {
  it("applies defaults", () => {
    const config = loadConfig(base);
    expect(config.serverRole).toMatchObject({ name: "all", background: true });
    expect(config.port).toBe(3000);
    expect(config.statementTimeout).toBe("30s");
    expect(config.databasePoolMax).toBe(10);
    expect(config.dataSchema).toBe("karta_data");
    expect(config.migrateOnStart).toBe(true);
    expect(config.storage.prefix).toBe("");
    // Unset: the glyphs module resolves the default dir (D-064).
    expect(config.glyphsDir).toBeUndefined();
    expect(loadConfig({ ...base, KARTA_GLYPHS_DIR: "/srv/glyphs" }).glyphsDir).toBe("/srv/glyphs");
  });

  it("defaults the migration URL to the runtime URL (D-047)", () => {
    expect(loadConfig(base).migrationDatabaseUrl).toBe(base.KARTA_DATABASE_URL);
    const owner = "postgresql://karta_owner:pw@127.0.0.1:5432/karta";
    expect(loadConfig({ ...base, KARTA_MIGRATION_DATABASE_URL: owner }).migrationDatabaseUrl).toBe(
      owner,
    );
  });

  it("takes the size of the connection pool (D-210)", () => {
    expect(loadConfig({ ...base, KARTA_DB_POOL_MAX: "4" }).databasePoolMax).toBe(4);
    for (const bad of ["0", "1", "2.5", "many"]) {
      expect(() => loadConfig({ ...base, KARTA_DB_POOL_MAX: bad })).toThrow(/KARTA_DB_POOL_MAX/);
    }
  });

  it("takes the time limit of public queries (D-223)", () => {
    const name = "KARTA_PUBLIC_QUERY_TIMEOUT_SECONDS";
    expect(loadConfig(base).publicQueryTimeoutMs).toBe(15_000);
    expect(loadConfig({ ...base, [name]: "4" }).publicQueryTimeoutMs).toBe(4000);
    for (const bad of ["0", "301", "2.5", "15s"]) {
      expect(() => loadConfig({ ...base, [name]: bad })).toThrow(name);
    }
  });

  it("normalises the public URLs and the storage prefix", () => {
    const config = loadConfig({ ...base, KARTA_STORAGE_PREFIX: "install-1" });
    expect(config.publicAppUrl).toBe("http://localhost:5173");
    expect(config.storage.prefix).toBe("install-1/");
  });

  it("lists every problem at once", () => {
    const run = () =>
      loadConfig({
        ...base,
        KARTA_SERVER_ROLE: "everything",
        KARTA_DATABASE_URL: "mysql://nope",
        KARTA_STORAGE_PREFIX: "/rooted",
        KARTA_DATA_SCHEMA: "Bad-Name",
      });
    expect(run).toThrow(/KARTA_SERVER_ROLE/);
    expect(run).toThrow(/KARTA_DATABASE_URL/);
    expect(run).toThrow(/KARTA_STORAGE_PREFIX/);
    expect(run).toThrow(/KARTA_DATA_SCHEMA/);
  });

  it("reads the first admin, lower-casing the email, and wants both settings or neither", () => {
    expect(loadConfig(base).firstAdmin).toBeUndefined();
    const config = loadConfig({
      ...base,
      KARTA_ADMIN_EMAIL: "Admin@Example.test",
      KARTA_ADMIN_PASSWORD: "twelve chars",
    });
    expect(config.firstAdmin).toEqual({
      email: "admin@example.test",
      password: "twelve chars",
      temporary: false,
    });
    expect(() => loadConfig({ ...base, KARTA_ADMIN_EMAIL: "a@example.test" })).toThrow(
      /set both KARTA_ADMIN_EMAIL and KARTA_ADMIN_PASSWORD/,
    );
    expect(() =>
      loadConfig({ ...base, KARTA_ADMIN_EMAIL: "a@example.test", KARTA_ADMIN_PASSWORD: "short" }),
    ).toThrow(/KARTA_ADMIN_PASSWORD/);
  });

  it("marks the first admin's password temporary only when asked (D-259)", () => {
    const admin = { KARTA_ADMIN_EMAIL: "a@example.test", KARTA_ADMIN_PASSWORD: "twelve chars" };
    const temporary = (value: string) =>
      loadConfig({ ...base, ...admin, KARTA_ADMIN_PASSWORD_TEMPORARY: value }).firstAdmin
        ?.temporary;
    expect(temporary("true")).toBe(true);
    expect(temporary("1")).toBe(true);
    expect(temporary("false")).toBe(false);
    expect(temporary("0")).toBe(false);
    expect(() => temporary("yes")).toThrow(/KARTA_ADMIN_PASSWORD_TEMPORARY/);
    // Without an admin to make, it says nothing.
    expect(
      loadConfig({ ...base, KARTA_ADMIN_PASSWORD_TEMPORARY: "true" }).firstAdmin,
    ).toBeUndefined();
  });

  it("refuses a short auth secret", () => {
    expect(() => loadConfig({ ...base, KARTA_AUTH_SECRET: "short" })).toThrow(/KARTA_AUTH_SECRET/);
  });

  describe("the values of .env.example (D-223)", () => {
    const examples = {
      KARTA_AUTH_SECRET: "change-me-to-a-random-secret-of-32-chars-or-more",
      KARTA_TILE_TOKEN_SECRET: "change-me-to-another-random-secret-of-32-chars",
      KARTA_ADMIN_EMAIL: "admin@example.com",
      KARTA_ADMIN_PASSWORD: "change-me-admin-password",
      KARTA_SECRETS_KEY: "change-me-to-32-random-bytes-in-base64",
      KARTA_STORAGE_SECRET_KEY: "change-me-storage-app",
      KARTA_DATABASE_URL: "postgresql://karta_app:change-me-app@postgres:5432/karta",
      KARTA_MIGRATION_DATABASE_URL: "postgresql://karta_owner:change-me-owner@postgres:5432/karta",
    };
    const at = (url: string, env: Record<string, string> = examples) =>
      loadConfig({ ...base, ...env, KARTA_PUBLIC_APP_URL: url });

    it.each([
      "http://localhost:5173",
      "http://app.localhost",
      "http://127.0.0.1:3000",
      "http://127.8.0.1",
      "http://[::1]:3000",
      "https://LOCALHOST",
    ])("are fine at %s", (url) => {
      expect(() => at(url)).not.toThrow();
    });

    it.each([
      "https://maps.example.org",
      "http://192.168.1.20:3000",
      "http://0.0.0.0:3000",
      "http://localhost.example.org",
      "http://127.0.0.1.example.org",
      "http://localhost@maps.example.org",
      "http://host.docker.internal:8787",
    ])("stop the start at %s, by name and never by value", (url) => {
      let message = "";
      try {
        at(url);
      } catch (error) {
        message = (error as Error).message;
      }
      for (const name of Object.keys(examples)) {
        if (name === "KARTA_ADMIN_EMAIL") expect(message).not.toContain(name);
        else expect(message).toContain(name);
      }
      expect(message).toContain("KARTA_APP_DB_PASSWORD");
      expect(message).not.toMatch(/change-me/i);
    });

    it("finds one alone, also with capitals, encoded, or as a previous secret", () => {
      const url = "https://maps.example.org";
      expect(() => at(url, {})).not.toThrow();
      for (const [name, value] of [
        ["KARTA_AUTH_SECRET", "Change-Me-to-a-random-secret-of-32-chars-or-more"],
        ["KARTA_TILE_TOKEN_PREVIOUS_SECRET", examples.KARTA_TILE_TOKEN_SECRET],
        ["KARTA_LISTEN_DATABASE_URL", "postgres://a:change%2Dme-app@db.example.org/karta"],
        ["KARTA_LISTEN_DATABASE_URL", "postgres://db.example.org/karta?password=change-me-app"],
      ] as const) {
        expect(() => at(url, { [name]: value })).toThrow(name);
      }
    });
  });

  it("takes a metrics token of 16 characters or more, and never quotes a refused one (D-183)", () => {
    expect(loadConfig(base).metricsToken).toBeUndefined();
    expect(loadConfig({ ...base, KARTA_METRICS_TOKEN: "" }).metricsToken).toBeUndefined();
    const shortest = "m".repeat(16);
    expect(loadConfig({ ...base, KARTA_METRICS_TOKEN: shortest }).metricsToken).toBe(shortest);
    for (const token of [shortest.slice(1), "a token with spaces in it"]) {
      const run = () => loadConfig({ ...base, KARTA_METRICS_TOKEN: token });
      expect(run).toThrow(/KARTA_METRICS_TOKEN/);
      expect(run).not.toThrow(token);
    }
  });

  it("refuses a missing public storage URL", () => {
    const { KARTA_PUBLIC_STORAGE_URL: _, ...rest } = base;
    expect(() => loadConfig(rest)).toThrow(/KARTA_PUBLIC_STORAGE_URL/);
  });

  it("reads sslmode=require as PostgreSQL's tools do, and leaves the rest alone (D-272)", () => {
    const at = (query: string) =>
      loadConfig({
        ...base,
        KARTA_DATABASE_URL: `postgresql://a:b%40c@db.example:5432/karta${query}`,
      }).databaseUrl;
    const ssl = (query: string) => new pg.Client({ connectionString: at(query) }).ssl;
    expect(ssl("?sslmode=require")).toEqual({ rejectUnauthorized: false });
    expect(ssl("?sslmode=verify-full")).toEqual({});
    expect(ssl("?sslmode=no-verify")).toEqual({ rejectUnauthorized: false });
    expect(ssl("")).toBe(false);
    expect(at("?sslmode=require&uselibpqcompat=true")).toMatch(
      /\?sslmode=require&uselibpqcompat=true$/,
    );
    expect(at("?sslmode=require")).toContain("a:b%40c@db.example:5432/karta?");
  });

  it("refuses a public storage URL with the bucket in the host, as AWS shows it (D-271)", () => {
    const at = (url: string) =>
      loadConfig({ ...base, KARTA_STORAGE_BUCKET: "maps", KARTA_PUBLIC_STORAGE_URL: url });
    expect(() => at("https://maps.s3.eu-central-1.amazonaws.com")).toThrow(/leave the bucket out/);
    expect(() => at("https://s3.eu-central-1.amazonaws.com")).not.toThrow();
    // A host of one's own may start with the bucket's name.
    expect(() => at("https://maps.example.org")).not.toThrow();
  });

  it("reads the Hatchet settings and the upload limit (D-060, D-061)", () => {
    const config = loadConfig({ ...base, HATCHET_CLIENT_TLS_STRATEGY: "none" });
    expect(config.hatchet).toEqual({
      token: "a.hatchet.token",
      hostPort: "localhost:7077",
      tlsStrategy: "none",
      apiUrl: undefined,
    });
    expect(config.uploadMaxBytes).toBe(2 * 1024 ** 3);
    expect(loadConfig({ ...base, KARTA_UPLOAD_MAX_BYTES: "1048576" }).uploadMaxBytes).toBe(1048576);
    expect(config.userStorageMaxBytes).toBeUndefined();
    const limit = (value: string) =>
      loadConfig({ ...base, KARTA_USER_STORAGE_MAX_BYTES: value }).userStorageMaxBytes;
    expect(limit("")).toBeUndefined();
    expect(limit("200000000")).toBe(200_000_000);
    expect(() => limit("0")).toThrow(/KARTA_USER_STORAGE_MAX_BYTES/);
    // For the whole installation (D-263): apart from the one for each person.
    expect(config.storageMaxBytes).toBeUndefined();
    const whole = (value: string) => loadConfig({ ...base, KARTA_STORAGE_MAX_BYTES: value });
    expect(whole("").storageMaxBytes).toBeUndefined();
    expect(whole("10737418240").storageMaxBytes).toBe(10 * 1024 ** 3);
    expect(whole("10737418240").userStorageMaxBytes).toBeUndefined();
    expect(() => whole("0")).toThrow(/KARTA_STORAGE_MAX_BYTES/);
    expect(() => whole("ten")).toThrow(/KARTA_STORAGE_MAX_BYTES/);
    expect(() => limit("200MB")).toThrow(/KARTA_USER_STORAGE_MAX_BYTES/);
    // The worker's setting, read the worker's way (D-258).
    expect(config.buildGraceSeconds).toBe(24 * 3600);
    const grace = (value: string) =>
      loadConfig({ ...base, KARTA_BUILD_GRACE_PERIOD: value }).buildGraceSeconds;
    expect([grace("90"), grace("5m"), grace("2 h"), grace("3d"), grace("45s")]).toEqual([
      90, 300, 7200, 259_200, 45,
    ]);
    expect(() => grace("soon")).toThrow(/KARTA_BUILD_GRACE_PERIOD/);
    expect(config.unusedUploadDays).toBeUndefined();
    const days = (value: string) =>
      loadConfig({ ...base, KARTA_UNUSED_UPLOAD_DAYS: value }).unusedUploadDays;
    expect(days("")).toBeUndefined();
    expect(days("0")).toBeUndefined();
    expect(days("30")).toBe(30);
    expect(() => days("-1")).toThrow(/KARTA_UNUSED_UPLOAD_DAYS/);
    expect(() => days("1.5")).toThrow(/KARTA_UNUSED_UPLOAD_DAYS/);
    expect(config.userUnfinishedLoads).toBe(100);
    const loads = (value: string) =>
      loadConfig({ ...base, KARTA_USER_UNFINISHED_LOADS: value }).userUnfinishedLoads;
    expect(loads("5")).toBe(5);
    expect(() => loads("0")).toThrow(/KARTA_USER_UNFINISHED_LOADS/);
    expect(config.attachments).toEqual({ maxBytes: 20 * 1024 ** 2, perFeature: 20 });
    expect(loadConfig({ ...base, KARTA_ATTACHMENTS_PER_FEATURE: "3" }).attachments.perFeature).toBe(
      3,
    );
    expect(() => loadConfig({ ...base, KARTA_ATTACHMENT_MAX_BYTES: "0" })).toThrow(
      /KARTA_ATTACHMENT_MAX_BYTES/,
    );
    expect(config.scheduleTimeoutMs).toBe(30 * 60_000);
    expect(() => loadConfig({ ...base, KARTA_SCHEDULE_TIMEOUT_MS: "86400000" })).toThrow(
      /KARTA_SCHEDULE_TIMEOUT_MS/,
    );
    expect(() => loadConfig({ ...base, KARTA_UPLOAD_MAX_BYTES: "0" })).toThrow(
      /KARTA_UPLOAD_MAX_BYTES/,
    );
  });

  it("needs Hatchet for the api and all roles, but not for tiles", () => {
    const { HATCHET_CLIENT_TOKEN: _t, HATCHET_CLIENT_HOST_PORT: _h, ...noHatchet } = base;
    expect(() => loadConfig(noHatchet)).toThrow(/HATCHET_CLIENT_TOKEN/);
    expect(() => loadConfig({ ...noHatchet, KARTA_SERVER_ROLE: "api" })).toThrow(
      /HATCHET_CLIENT_HOST_PORT/,
    );
    // Compose passes an empty token when none is set.
    expect(() => loadConfig({ ...base, HATCHET_CLIENT_TOKEN: "" })).toThrow(/HATCHET_CLIENT_TOKEN/);
    const tiles = loadConfig({ ...noHatchet, KARTA_SERVER_ROLE: "tiles" });
    expect(tiles.hatchet).toBeUndefined();
    expect(loadConfig({ ...base, KARTA_SERVER_ROLE: "tiles" }).hatchet).toBeUndefined();
  });

  it("takes a list of roles (D-185)", () => {
    const roles = (KARTA_SERVER_ROLE: string) =>
      loadConfig({ ...base, KARTA_SERVER_ROLE }).serverRole;
    expect(roles("all")).toEqual({ api: true, tiles: true, background: true, name: "all" });
    expect(roles("tiles, api")).toEqual({
      api: true,
      tiles: true,
      background: false,
      name: "api,tiles",
    });
    expect(roles("background")).toEqual({
      api: false,
      tiles: false,
      background: true,
      name: "background",
    });
    expect(() => roles("api,api")).toThrow(/"api" twice/);
    expect(() => roles("api,all")).toThrow(/stands alone/);
    expect(() => roles("api,worker")).toThrow(/"worker" is not a role/);
    expect(() => roles("api,")).toThrow(/"" is not a role/);
    expect(() => roles("")).toThrow(/KARTA_SERVER_ROLE/);
    const { HATCHET_CLIENT_TOKEN: _, ...noHatchet } = base;
    expect(() => loadConfig({ ...noHatchet, KARTA_SERVER_ROLE: "background,tiles" })).toThrow(
      /HATCHET_CLIENT_TOKEN/,
    );
  });

  it("reads the published-mode settings (D-079, D-080)", () => {
    const config = loadConfig(base);
    expect(config.signedUrlTtlSeconds).toBe(300);
    expect(config.pmtilesCacheBytes).toBe(64 * 1024 ** 2);
    const set = loadConfig({
      ...base,
      KARTA_SIGNED_URL_TTL_SECONDS: "600",
      KARTA_PMTILES_CACHE_BYTES: "1048576",
    });
    expect(set.signedUrlTtlSeconds).toBe(600);
    expect(set.pmtilesCacheBytes).toBe(1048576);
    expect(() => loadConfig({ ...base, KARTA_SIGNED_URL_TTL_SECONDS: "30" })).toThrow(
      /KARTA_SIGNED_URL_TTL_SECONDS/,
    );
    expect(() => loadConfig({ ...base, KARTA_SIGNED_URL_TTL_SECONDS: "7200" })).toThrow(
      /KARTA_SIGNED_URL_TTL_SECONDS/,
    );
    expect(() => loadConfig({ ...base, KARTA_PMTILES_CACHE_BYTES: "1000" })).toThrow(
      /KARTA_PMTILES_CACHE_BYTES/,
    );
  });

  it("reads the OGC API Features settings (D-088)", () => {
    expect(loadConfig(base).featuresExtraCrs).toEqual([]);
    expect(loadConfig(base).featuresMaxLimit).toBe(10_000);
    const set = loadConfig({
      ...base,
      KARTA_FEATURES_EXTRA_CRS: "2154, EPSG:25832",
      KARTA_FEATURES_MAX_LIMIT: "500",
    });
    expect(set.featuresExtraCrs).toEqual([2154, 25832]);
    expect(set.featuresMaxLimit).toBe(500);
    expect(() => loadConfig({ ...base, KARTA_FEATURES_EXTRA_CRS: "2154,lambert" })).toThrow(
      /KARTA_FEATURES_EXTRA_CRS/,
    );
    expect(() => loadConfig({ ...base, KARTA_FEATURES_MAX_LIMIT: "0" })).toThrow(
      /KARTA_FEATURES_MAX_LIMIT/,
    );
  });

  it("reads the proxy settings (D-092, D-094), with defaults", () => {
    const d = loadConfig(base).proxy;
    expect(d).toMatchObject({
      timeoutMs: 10_000,
      maxBytes: 8 * 1024 * 1024,
      maxInFlight: 16,
      queue: 64,
      queueTimeoutMs: 2000,
    });
    expect(d.allowPrivate.entries).toEqual([]);
    const set = loadConfig({
      ...base,
      KARTA_PROXY_ALLOW_PRIVATE: "geoserver.internal, 10.20.0.0/16",
      KARTA_PROXY_TIMEOUT_MS: "5000",
      KARTA_PROXY_QUEUE: "0",
    }).proxy;
    expect(set.allowPrivate.entries).toEqual(["geoserver.internal", "10.20.0.0/16"]);
    expect(set.allowPrivate.allows("geoserver.internal", "10.0.0.1")).toBe(true);
    expect(set.timeoutMs).toBe(5000);
    expect(set.queue).toBe(0);
    expect(() => loadConfig({ ...base, KARTA_PROXY_ALLOW_PRIVATE: "*.internal" })).toThrow(
      /KARTA_PROXY_ALLOW_PRIVATE/,
    );
    expect(() => loadConfig({ ...base, KARTA_PROXY_MAX_IN_FLIGHT: "0" })).toThrow(
      /KARTA_PROXY_MAX_IN_FLIGHT/,
    );
  });

  it("reads the secrets keys (D-093); a malformed one stops the start without echoing it", () => {
    expect(loadConfig(base).secrets).toEqual({ key: undefined, previousKey: undefined });
    const key = Buffer.alloc(32, 7);
    const old = Buffer.alloc(32, 9);
    const config = loadConfig({
      ...base,
      KARTA_SECRETS_KEY: key.toString("base64"),
      KARTA_SECRETS_PREVIOUS_KEY: old.toString("base64"),
    });
    expect(config.secrets.key?.equals(key)).toBe(true);
    expect(config.secrets.previousKey?.equals(old)).toBe(true);
    expect(loadConfig({ ...base, KARTA_SECRETS_KEY: "" }).secrets.key).toBeUndefined();
    // The example of .env.example is no key: on this machine Karta starts without one.
    const example = /^KARTA_SECRETS_KEY=(change-me.*)$/m.exec(
      readFileSync(new URL("../../../../.env.example", import.meta.url), "utf8"),
    )?.[1];
    expect(example).toBeDefined();
    expect(loadConfig({ ...base, KARTA_SECRETS_KEY: example }).secrets.key).toBeUndefined();
    expect(() =>
      loadConfig({
        ...base,
        KARTA_PUBLIC_APP_URL: "https://maps.example.org",
        KARTA_PUBLIC_STORAGE_URL: "https://files.example.org",
        KARTA_SECRETS_KEY: example,
      }),
    ).toThrow(/✖ KARTA_SECRETS_KEY/);
    const short = Buffer.alloc(16, 3).toString("base64");
    let message = "";
    try {
      loadConfig({ ...base, KARTA_SECRETS_KEY: short });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/KARTA_SECRETS_KEY/);
    expect(message).not.toContain(short);
    expect(() => loadConfig({ ...base, KARTA_SECRETS_PREVIOUS_KEY: "not base64!" })).toThrow(
      /KARTA_SECRETS_PREVIOUS_KEY/,
    );
  });

  it("reads the export settings (D-100)", () => {
    expect(loadConfig(base).exports).toEqual({
      ttlHours: 168,
      maxFeatures: 1_000_000,
      maxBytes: 2 * 1024 ** 3,
      timeoutSeconds: 3600,
    });
    const set = loadConfig({
      ...base,
      KARTA_EXPORT_TTL_HOURS: "1",
      KARTA_EXPORT_MAX_FEATURES: "5000",
      KARTA_EXPORT_MAX_BYTES: "1048576",
      KARTA_EXPORT_TIMEOUT_SECONDS: "60",
    }).exports;
    expect(set).toEqual({ ttlHours: 1, maxFeatures: 5000, maxBytes: 1048576, timeoutSeconds: 60 });
    expect(() => loadConfig({ ...base, KARTA_EXPORT_TTL_HOURS: "0" })).toThrow(
      /KARTA_EXPORT_TTL_HOURS/,
    );
    expect(() => loadConfig({ ...base, KARTA_EXPORT_MAX_FEATURES: "lots" })).toThrow(
      /KARTA_EXPORT_MAX_FEATURES/,
    );
  });

  it("bounds the table sorted without an index (D-164); 0 allows indexed columns only", () => {
    expect(loadConfig(base).sortMaxRows).toBe(500_000);
    expect(loadConfig({ ...base, KARTA_SORT_MAX_ROWS: "0" }).sortMaxRows).toBe(0);
    for (const bad of ["-1", "1.5", "many"]) {
      expect(() => loadConfig({ ...base, KARTA_SORT_MAX_ROWS: bad }), bad).toThrow(
        /KARTA_SORT_MAX_ROWS/,
      );
    }
  });

  it("turns email on with both mail settings, off with neither (D-120)", () => {
    expect(loadConfig(base).mail).toBeUndefined();
    // Compose passes unset values as empty strings.
    expect(loadConfig({ ...base, KARTA_SMTP_URL: "", KARTA_MAIL_FROM: "" }).mail).toBeUndefined();
    const url = "smtps://user%40example.org:p%40ss@mail.example.org:465";
    expect(
      loadConfig({ ...base, KARTA_SMTP_URL: url, KARTA_MAIL_FROM: " Karta <karta@x.org> " }).mail,
    ).toEqual({
      smtpUrl: url,
      from: "Karta <karta@x.org>",
    });
    const plain = { KARTA_SMTP_URL: "smtp://localhost:1025", KARTA_MAIL_FROM: "karta@localhost" };
    expect(loadConfig({ ...base, ...plain }).mail?.from).toBe("karta@localhost");
  });

  it("refuses one mail setting without the other, a bad URL or a bad sender", () => {
    expect(() => loadConfig({ ...base, KARTA_SMTP_URL: "smtp://localhost:1025" })).toThrow(
      /set both KARTA_SMTP_URL and KARTA_MAIL_FROM/,
    );
    expect(() => loadConfig({ ...base, KARTA_MAIL_FROM: "karta@localhost" })).toThrow(
      /KARTA_MAIL_FROM/,
    );
    const from = { KARTA_MAIL_FROM: "karta@localhost" };
    for (const bad of ["http://mail.example.org", "smtp://", "mail.example.org:25", "smtp:/x"]) {
      expect(() => loadConfig({ ...base, ...from, KARTA_SMTP_URL: bad })).toThrow(/KARTA_SMTP_URL/);
    }
    for (const bad of ["karta", "Karta <karta>", "<a@b> trailing", "a@b c@d"]) {
      expect(() =>
        loadConfig({ ...base, KARTA_SMTP_URL: "smtp://localhost", KARTA_MAIL_FROM: bad }),
      ).toThrow(/KARTA_MAIL_FROM/);
    }
  });

  it("never puts the SMTP password in an error or a summary", () => {
    const secret = "hunter2-very-secret";
    let message = "";
    try {
      loadConfig({ ...base, KARTA_SMTP_URL: `ftp://me:${secret}@host`, KARTA_MAIL_FROM: "a@b" });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/KARTA_SMTP_URL/);
    expect(message).not.toContain(secret);
    expect(redactSmtpUrl(`smtp://me:${secret}@mail.example.org:587`)).toBe(
      "smtp://me:***@mail.example.org:587",
    );
    expect(redactSmtpUrl("smtp://mail.example.org")).toBe("smtp://mail.example.org");
  });

  it("trusts X-Forwarded-For only when told to (D-121)", () => {
    expect(loadConfig(base).trustProxy).toBe(false);
    expect(loadConfig({ ...base, KARTA_TRUST_PROXY: "true" }).trustProxy).toBe(true);
    expect(() => loadConfig({ ...base, KARTA_TRUST_PROXY: "yes" })).toThrow(/KARTA_TRUST_PROXY/);
  });

  describe("single sign-on (D-137, D-194)", () => {
    const sso = {
      KARTA_SSO_TYPE: "oidc",
      KARTA_SSO_ISSUER: "https://login.example.org/realms/main/",
      KARTA_SSO_CLIENT_ID: "karta",
      KARTA_SSO_CLIENT_SECRET: "s3cret",
    };

    it("is off unless issuer, client id and secret are all set", () => {
      expect(loadConfig(base).sso).toBeUndefined();
      expect(loadConfig({ ...base, KARTA_SSO_ISSUER: "", KARTA_SSO_CLIENT_ID: "" }).sso).toBe(
        undefined,
      );
      expect(() =>
        loadConfig({
          ...base,
          KARTA_SSO_ISSUER: sso.KARTA_SSO_ISSUER,
          KARTA_SSO_CLIENT_ID: "k",
        }),
      ).toThrow(/set it to oidc, github or oauth2/);
      const { KARTA_SSO_CLIENT_SECRET: _, ...without } = sso;
      expect(() => loadConfig({ ...base, ...without })).toThrow(/KARTA_SSO_CLIENT_SECRET/);
    });

    it("has safe defaults", () => {
      expect(loadConfig({ ...base, ...sso }).sso).toEqual({
        type: "oidc",
        issuer: "https://login.example.org/realms/main",
        clientId: "karta",
        clientSecret: "s3cret",
        name: "single sign-on",
        scopes: ["openid", "email", "profile"],
        trustEmail: false,
        createUsers: false,
        personalTeams: false,
        personalTeamsPublic: false,
        defaultRole: undefined,
        roleMapping: undefined,
        teamMapping: undefined,
      });
    });

    it("reads the options", () => {
      const settings = loadConfig({
        ...base,
        ...sso,
        KARTA_SSO_NAME: " Keycloak ",
        KARTA_SSO_SCOPES: "openid email profile groups",
        KARTA_SSO_TRUST_EMAIL: "true",
        KARTA_SSO_CREATE_USERS: "true",
        KARTA_SSO_DEFAULT_ROLE: "Viewer",
        KARTA_SSO_ROLE_CLAIM: "realm_access.roles",
        KARTA_SSO_ROLE_MAP: '{"gis-admins":"Admin","gis-team":" Editor "}',
        KARTA_SSO_TEAM_MAP: '{"forestry":" Forestry ","roads":"Roads and bridges"}',
      }).sso;
      expect(settings).toMatchObject({
        name: "Keycloak",
        scopes: ["openid", "email", "profile", "groups"],
        trustEmail: true,
        createUsers: true,
        defaultRole: "viewer",
        roleMapping: {
          claim: "realm_access.roles",
          map: [
            ["gis-admins", "admin"],
            ["gis-team", "editor"],
          ],
        },
        teamMapping: {
          claim: "realm_access.roles",
          map: [
            ["forestry", "Forestry"],
            ["roads", "Roads and bridges"],
          ],
        },
      });
    });

    it("refuses inconsistent or malformed options", () => {
      const bad: [Record<string, string>, RegExp][] = [
        [{ KARTA_SSO_ISSUER: "login.example.org" }, /KARTA_SSO_ISSUER/],
        [{ KARTA_SSO_SCOPES: "email profile" }, /must include "openid"/],
        [{ KARTA_SSO_CREATE_USERS: "true" }, /KARTA_SSO_DEFAULT_ROLE or KARTA_SSO_ROLE_MAP/],
        [{ KARTA_SSO_ROLE_CLAIM: "groups" }, /KARTA_SSO_ROLE_CLAIM/],
        [{ KARTA_SSO_ROLE_MAP: '{"x":"viewer"}' }, /KARTA_SSO_ROLE_CLAIM/],
        [{ KARTA_SSO_TEAM_MAP: '{"x":"Forestry"}' }, /KARTA_SSO_ROLE_CLAIM/],
        [{ KARTA_SSO_ROLE_CLAIM: "groups", KARTA_SSO_TEAM_MAP: '{"x":""}' }, /team name/],
        [{ KARTA_SSO_ROLE_CLAIM: "groups", KARTA_SSO_TEAM_MAP: "x" }, /JSON object/],
        [{ KARTA_SSO_ROLE_CLAIM: "a b", KARTA_SSO_ROLE_MAP: '{"x":"Viewer"}' }, /dotted path/],
        [{ KARTA_SSO_ROLE_CLAIM: "groups", KARTA_SSO_ROLE_MAP: "[]" }, /JSON object/],
        [{ KARTA_SSO_ROLE_CLAIM: "groups", KARTA_SSO_ROLE_MAP: "{}" }, /at least one group/],
        [{ KARTA_SSO_ROLE_CLAIM: "groups", KARTA_SSO_ROLE_MAP: '{"x":1}' }, /other than a role/],
        [
          { KARTA_SSO_ROLE_CLAIM: "groups", KARTA_SSO_ROLE_MAP: '{"x":"Foresters"}' },
          /"x" to "Foresters", which is not a role: use admin, publisher, editor, viewer.*KARTA_SSO_TEAM_MAP/,
        ],
        [{ KARTA_SSO_DEFAULT_ROLE: "Foresters" }, /"Foresters" is not a role/],
        [{ KARTA_SSO_DEFAULT_ROLE: "Admin" }, /cannot be admin/],
      ];
      for (const [env, message] of bad) {
        expect(() => loadConfig({ ...base, ...sso, ...env })).toThrow(message);
      }
    });

    it("takes a team map without a role map, which leaves roles as set in Karta", () => {
      const settings = loadConfig({
        ...base,
        ...sso,
        KARTA_SSO_ROLE_CLAIM: "groups",
        KARTA_SSO_TEAM_MAP: '{"forestry":"Forestry"}',
      }).sso;
      expect(settings?.roleMapping).toBeUndefined();
      expect(settings?.teamMapping).toEqual({ claim: "groups", map: [["forestry", "Forestry"]] });
    });

    it("needs little for GitHub, and nothing that doesn't go with it", () => {
      const github = {
        ...base,
        KARTA_SSO_TYPE: "github",
        KARTA_SSO_CLIENT_ID: "id",
        KARTA_SSO_CLIENT_SECRET: "s3cret",
      };
      expect(loadConfig(github).sso).toMatchObject({
        type: "github",
        name: "GitHub",
        profileUrl: "https://api.github.com/user",
        scopes: ["user:email"],
        pkce: true,
      });
      const bad = {
        KARTA_SSO_ISSUER: "https://github.com",
        KARTA_SSO_SCOPES: "repo",
        KARTA_SSO_TRUST_EMAIL: "true",
        KARTA_SSO_PKCE: "false",
        KARTA_SSO_TOKEN_URL: "https://github.com/x",
        KARTA_SSO_ROLE_CLAIM: "groups",
      };
      for (const [name, value] of Object.entries(bad)) {
        expect(() => loadConfig({ ...github, [name]: value }), name).toThrow(name);
      }
      expect(() =>
        loadConfig({
          ...github,
          KARTA_SSO_ROLE_CLAIM: "g",
          KARTA_SSO_TEAM_MAP: '{"a":"b"}',
        }),
      ).toThrow(/KARTA_SSO_TEAM_MAP/);
    });

    it("takes any OAuth 2.0 provider by its addresses, over HTTPS", () => {
      const oauth2 = {
        ...base,
        KARTA_SSO_TYPE: "oauth2",
        KARTA_SSO_CLIENT_ID: "id",
        KARTA_SSO_CLIENT_SECRET: "s3cret",
        KARTA_SSO_AUTHORIZE_URL: "https://id.example.org/authorize",
        KARTA_SSO_TOKEN_URL: "https://id.example.org/token",
        KARTA_SSO_PROFILE_URL: "https://id.example.org/me",
      };
      expect(loadConfig(oauth2).sso).toMatchObject({
        type: "oauth2",
        scopes: [],
        fields: { id: "id", email: "email", emailVerified: "email_verified", name: "name" },
      });
      expect(
        loadConfig({ ...oauth2, KARTA_SSO_FIELD_ID: "user.id", KARTA_SSO_PKCE: "false" }).sso,
      ).toMatchObject({ pkce: false, fields: { id: "user.id" } });
      expect(() => loadConfig({ ...oauth2, KARTA_SSO_TOKEN_URL: "" })).toThrow(
        /KARTA_SSO_TOKEN_URL/,
      );
      expect(() =>
        loadConfig({ ...oauth2, KARTA_SSO_TOKEN_URL: "http://id.example.org/token" }),
      ).toThrow(/must be HTTPS/);
      const local = { ...oauth2, KARTA_SSO_TOKEN_URL: "http://localhost:9000/token" };
      expect(loadConfig(local).sso).toBeDefined();
    });

    it("takes empty switches as unset, and says when settings have no type", () => {
      const empty = { KARTA_SSO_PKCE: "", KARTA_SSO_TRUST_EMAIL: "", KARTA_SSO_CREATE_USERS: "" };
      expect(loadConfig({ ...base, ...sso, ...empty }).sso?.createUsers).toBe(false);
      for (const [name, value] of Object.entries({
        KARTA_SSO_NAME: "Us",
        KARTA_SSO_CREATE_USERS: "true",
        KARTA_SSO_DEFAULT_ROLE: "viewer",
        KARTA_SSO_PKCE: "false",
      })) {
        expect(() => loadConfig({ ...base, [name]: value }), name).toThrow(/KARTA_SSO_TYPE/);
      }
      for (const issuer of ["HTTPS://login.example.org", "https:login.example.org"]) {
        expect(() => loadConfig({ ...base, ...sso, KARTA_SSO_ISSUER: issuer }), issuer).toThrow(
          /must be an HTTPS address/,
        );
      }
      const defaults = { KARTA_SSO_PKCE: "true", KARTA_SSO_CREATE_USERS: "false" };
      expect(loadConfig({ ...base, ...defaults }).sso).toBeUndefined();
      expect(() =>
        loadConfig({ ...base, ...sso, KARTA_SSO_ISSUER: "https://u:hunter2@login.example.org" }),
      ).toThrow(/must not hold a user name or password/);
    });

    it("gives personal teams only with accounts just in time (D-195)", () => {
      const team = { ...base, ...sso, KARTA_SSO_NEW_USER_TEAM: "personal" };
      expect(() => loadConfig(team)).toThrow(/KARTA_SSO_NEW_USER_TEAM/);
      const users = { KARTA_SSO_CREATE_USERS: "true", KARTA_SSO_DEFAULT_ROLE: "publisher" };
      expect(loadConfig({ ...team, ...users }).sso?.personalTeams).toBe(true);
      // Their teams may make things public only where the operator says so (D-208).
      const open = { KARTA_SSO_NEW_USER_TEAM_PUBLIC: "true" };
      expect(loadConfig({ ...team, ...users }).sso?.personalTeamsPublic).toBe(false);
      expect(loadConfig({ ...team, ...users, ...open }).sso?.personalTeamsPublic).toBe(true);
      expect(() => loadConfig({ ...base, ...open })).toThrow(/KARTA_SSO_NEW_USER_TEAM_PUBLIC/);
      expect(() => loadConfig({ ...base, ...sso, KARTA_SSO_NEW_USER_TEAM: "own" })).toThrow(
        /KARTA_SSO_NEW_USER_TEAM/,
      );
    });

    it("never quotes the client secret in an error", () => {
      let message = "";
      try {
        loadConfig({ ...base, ...sso, KARTA_SSO_ISSUER: "not a url" });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(/KARTA_SSO_ISSUER/);
      expect(message).not.toContain("s3cret");
    });
  });
});
