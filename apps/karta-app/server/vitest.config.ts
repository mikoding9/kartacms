import { defineConfig } from "vitest/config";

// Local runs read the repository's .env.dev (the addresses as the host sees
// them, the test admin URL), then .env (database passwords). A file read first
// wins: loadEnvFile never replaces a variable already set (D-144).
for (const file of ["../../../.env.dev", "../../../.env"]) {
  try {
    process.loadEnvFile(file);
  } catch {
    // Not there (as in CI): the environment is set by the caller.
  }
}

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
