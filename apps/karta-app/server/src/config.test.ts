import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

const base = {
  KARTA_PUBLIC_APP_URL: "http://localhost:5173/",
  KARTA_PUBLIC_STORAGE_URL: "http://localhost:9000",
  KARTA_DATABASE_URL: "postgresql://karta_app:pw@127.0.0.1:5432/karta",
  KARTA_STORAGE_ENDPOINT: "http://127.0.0.1:9000",
  KARTA_STORAGE_BUCKET: "karta",
  KARTA_STORAGE_ACCESS_KEY: "key",
  KARTA_STORAGE_SECRET_KEY: "secret",
};

describe("loadConfig", () => {
  it("applies defaults", () => {
    const config = loadConfig(base);
    expect(config.serverRole).toBe("all");
    expect(config.port).toBe(3000);
    expect(config.statementTimeout).toBe("30s");
    expect(config.dataSchema).toBe("karta_data");
    expect(config.migrateOnStart).toBe(true);
    expect(config.storage.prefix).toBe("");
  });

  it("defaults the migration URL to the runtime URL (D-047)", () => {
    expect(loadConfig(base).migrationDatabaseUrl).toBe(base.KARTA_DATABASE_URL);
    const owner = "postgresql://karta_owner:pw@127.0.0.1:5432/karta";
    expect(loadConfig({ ...base, KARTA_MIGRATION_DATABASE_URL: owner }).migrationDatabaseUrl).toBe(
      owner,
    );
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

  it("refuses a missing public storage URL", () => {
    const { KARTA_PUBLIC_STORAGE_URL: _, ...rest } = base;
    expect(() => loadConfig(rest)).toThrow(/KARTA_PUBLIC_STORAGE_URL/);
  });
});
