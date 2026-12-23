import { createRequire } from "node:module";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// The style tests validate generated layers with the MapLibre style spec. It is
// not a dependency of this package, but maplibre-gl depends on it: resolve it
// from there, under a name of its own (declared in src/test/style-spec.d.ts).
const fromMaplibre = createRequire(
  createRequire(import.meta.url).resolve("maplibre-gl/package.json"),
);
const styleSpec = fromMaplibre.resolve("@maplibre/maplibre-gl-style-spec");

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { "karta-test-style-spec": styleSpec },
  },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["./src/test/setup.ts"],
    // CI runs these beside the server's tests on a few shared cores, where a test
    // that types into a form and renders the page can pass 5 s without being wrong.
    testTimeout: 15_000,
  },
});
