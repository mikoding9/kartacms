import { defineConfig, devices } from "@playwright/test";
import { ADMIN_STATE, APP_URL, RESULTS } from "./support/stack.ts";

const ci = Boolean(process.env.CI);
// The pages a visitor opens are also tried at a phone's size: tag those tests "@phone".
const phone = { grep: /@phone/ };

export default defineConfig({
  testDir: "tests",
  outputDir: `${RESULTS}/output`,
  // Every test makes its own data, so tests can run beside each other.
  fullyParallel: true,
  forbidOnly: ci,
  // A retry that passes is reported as flaky, and is to be looked at.
  retries: ci ? 1 : 0,
  workers: ci ? 2 : 3,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: [["list"], ["html", { outputFolder: `${RESULTS}/report`, open: "never" }]],
  use: {
    baseURL: APP_URL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    { name: "setup", testMatch: "sign-in.setup.ts" },
    ...(
      [
        ["chromium", devices["Desktop Chrome"], {}],
        ["firefox", devices["Desktop Firefox"], {}],
        ["webkit", devices["Desktop Safari"], {}],
        ["phone-chromium", devices["Pixel 7"], phone],
        ["phone-webkit", devices["iPhone 15"], phone],
      ] as const
    ).map(([name, device, only]) => ({
      name,
      ...only,
      use: { ...device, storageState: ADMIN_STATE },
      dependencies: ["setup"],
    })),
  ],
});
