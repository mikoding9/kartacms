// Applies migrations and the seed without starting the server:
// `pnpm --filter @karta/server db:migrate`.
import { loadConfig } from "../config.js";
import { setupDatabase } from "../db/setup.js";

// Migrating needs only the database and seed settings. Validated as the tiles
// role, so settings only the api role needs (Hatchet) are not required here.
const config = loadConfig({ ...process.env, KARTA_SERVER_ROLE: "tiles" });
await setupDatabase({
  migrationDatabaseUrl: config.migrationDatabaseUrl,
  dataSchema: config.dataSchema,
  basemapSeedFile: config.basemapSeedFile,
  log: (m) => console.log(m),
});
