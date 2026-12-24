import { afterEach, expect, it, vi } from "vitest";
import { zodWithoutEval } from "./zodWithoutEval.ts";

const holder = globalThis as { __zod_globalConfig?: Record<string, unknown> | undefined };
const before = holder.__zod_globalConfig;
afterEach(() => {
  holder.__zod_globalConfig = before;
  vi.resetModules();
});

it("tells zod not to try eval, and keeps its other settings (D-182)", () => {
  holder.__zod_globalConfig = { customError: "mine" };
  zodWithoutEval();
  expect(holder.__zod_globalConfig).toEqual({ customError: "mine", jitless: true });
});
