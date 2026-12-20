import { defineConfig } from "vitest/config";

// Local runs read the repository's .env (database passwords, test admin URL).
try {
  process.loadEnvFile("../../../.env");
} catch {
  // No .env (as in CI): the environment is set by the caller.
}

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
