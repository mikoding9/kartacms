import { defineConfig } from "drizzle-kit";

// Only `generate` is used: migrations are applied by karta-app at start
// (src/db/setup.ts), under an advisory lock, never by drizzle-kit itself.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./migrations",
  schemaFilter: ["karta"],
  casing: "snake_case",
  migrations: {
    schema: "karta",
    table: "schema_migrations",
  },
});
