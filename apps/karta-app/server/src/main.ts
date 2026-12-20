import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createDb } from "./db/client.js";
import { setupDatabase } from "./db/setup.js";

const log = (message: string) => console.log(`[karta-app] ${message}`);

async function main(): Promise<void> {
  const config = loadConfig();

  if (config.migrateOnStart) {
    await setupDatabase({
      migrationDatabaseUrl: config.migrationDatabaseUrl,
      dataSchema: config.dataSchema,
      basemapSeedFile: config.basemapSeedFile,
      log,
    });
  }

  const db = createDb(config.databaseUrl, config.statementTimeout);
  await db.$client.query("select 1"); // Fail fast if the runtime role cannot connect.

  const app = createApp({ serverRole: config.serverRole, webDist: config.webDist });
  const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
    log(`Serving role "${config.serverRole}" on http://${info.address}:${info.port}`);
  });

  const shutdown = () => {
    log("Shutting down.");
    server.close(() => void db.$client.end().then(() => process.exit(0)));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

/** The message of an error and of each cause behind it (drizzle wraps driver errors). */
function describe(error: unknown): string {
  const parts: string[] = [];
  for (let e: unknown = error; e; e = e instanceof Error ? e.cause : undefined) {
    parts.push(e instanceof Error ? e.message.trim() : String(e));
  }
  return parts.join("\n  caused by: ");
}

main().catch((error: unknown) => {
  console.error(`[karta-app] ${describe(error)}`);
  process.exit(1);
});
