import { describe, expect, it } from "vitest";
import type { CatalogueSetting, SettingsService } from "../catalogue/settings.js";
import { CATALOGUE_DEFAULT } from "../catalogue/settings.js";
import { type ApiDeps, apiRoutes } from "./api.js";

/** Any other dependency: a callable that answers itself, so building the routes works. */
function stub(): unknown {
  const fn = () => stub();
  return new Proxy(fn, {
    get: (_target, key) => (key === "then" ? undefined : stub()),
    apply: () => stub(),
  });
}

function api(overrides: Partial<ApiDeps>) {
  const deps = new Proxy(overrides, {
    get: (target, key) => (key in target ? target[key as keyof ApiDeps] : stub()),
  }) as ApiDeps;
  return apiRoutes(deps);
}

const settingsWith = (catalogue: () => Promise<CatalogueSetting>) =>
  ({ catalogue }) as unknown as SettingsService;

async function health(overrides: Partial<ApiDeps>) {
  const res = await api(overrides).request("/health");
  expect(res.status).toBe(200);
  return (await res.json()) as { status: string; catalogue: unknown };
}

describe("GET /api/health catalogue (D-148)", () => {
  it("names the public catalogue when it is on", async () => {
    const settings = settingsWith(async () => ({
      ...CATALOGUE_DEFAULT,
      enabled: true,
      title: "Open data",
    }));
    expect((await health({ settings })).catalogue).toEqual({ title: "Open data" });
  });

  it("is null when the catalogue is off or there are no settings", async () => {
    const off = settingsWith(async () => ({
      ...CATALOGUE_DEFAULT,
      enabled: false,
      title: "Open data",
    }));
    expect((await health({ settings: off })).catalogue).toBeNull();
    expect((await health({ settings: undefined })).catalogue).toBeNull();
  });

  it("stays ok when the setting cannot be read", async () => {
    const broken = settingsWith(async () => {
      throw new Error("database down");
    });
    const body = await health({ settings: broken });
    expect(body).toMatchObject({ status: "ok", catalogue: null });
  });
});
