// Applies migrations and the seed without starting the server:
// `pnpm --filter @karta/server db:migrate`.
import { loadConfig } from "../config.js";
import { setupDatabase } from "../db/setup.js";

const config = loadConfig();
await setupDatabase({
  migrationDatabaseUrl: config.migrationDatabaseUrl,
  dataSchema: config.dataSchema,
  basemapSeedFile: config.basemapSeedFile,
  log: (m) => console.log(m),
});
