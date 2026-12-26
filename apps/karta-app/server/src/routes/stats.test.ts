import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { AuthEnv, CurrentUser } from "../auth/guard.js";
import type { StatsService } from "../stats/service.js";
import { type StatsDeps, statsRoutes } from "./stats.js";

const ADMIN: CurrentUser = {
  id: "admin-1",
  email: "a@example.test",
  name: "A",
  role: "admin",
  isAdmin: true,
  teams: [],
};
const EDITOR: CurrentUser = {
  ...ADMIN,
  id: "editor-1",
  role: "editor",
  isAdmin: false,
};

const PUBLISHER: CurrentUser = { ...EDITOR, id: "publisher-1", role: "publisher" };

const layers = [{ id: "l1" }, { id: "l2" }, { id: "l3" }];
const styleCalls: string[][] = [];
const stats: StatsService = {
  styleCount: async (ids) => {
    styleCalls.push(ids);
    return ids.length * 2;
  },
  admin: async () => ({ users: 4, storageBytes: 1234, jobs: { running: 1, failed24h: 2 } }),
  // Only the publisher has done anything.
  firstSteps: async (id) => ({
    data: id === PUBLISHER.id,
    style: false,
    map: id === PUBLISHER.id,
    share: false,
  }),
};

function deps(overrides: Partial<StatsDeps> = {}): StatsDeps {
  return {
    registry: { list: async () => layers as never },
    permissions: {
      access: async () => new Map([["l2", {} as never]]),
    },
    maps: { list: async (actor) => (actor ? [{}] : [{}, {}, {}]) as never },
    unreadable: async () => [],
    stats,
    ...overrides,
  };
}

function get(user: CurrentUser, d: StatsDeps = deps()) {
  const app = new Hono<AuthEnv>();
  app.use(async (c, next) => {
    c.set("user", user);
    await next();
  });
  app.route("/api", statsRoutes(d));
  return app.request("/api/stats");
}

describe("GET /api/stats (D-145)", () => {
  it("gives admins every figure", async () => {
    styleCalls.length = 0;
    const res = await get(ADMIN);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      layers: 3,
      maps: 3,
      styles: 6,
      users: 4,
      storageBytes: 1234,
      jobs: { running: 1, failed24h: 2 },
      firstSteps: { data: false, style: false, map: false, share: false },
    });
    expect(styleCalls).toEqual([["l1", "l2", "l3"]]);
  });

  it("gives other users what they can read, and null for admin figures", async () => {
    const res = await get(EDITOR);
    expect(await res.json()).toEqual({
      layers: 1,
      maps: 1,
      styles: 2,
      users: null,
      storageBytes: null,
      jobs: null,
      firstSteps: null,
    });
  });

  it("tells a publisher which first steps they have done themselves", async () => {
    const res = await get(PUBLISHER);
    expect(await res.json()).toMatchObject({
      jobs: null,
      firstSteps: { data: true, style: false, map: true, share: false },
    });
  });

  it("counts no layer for a non-admin without a permission service", async () => {
    const res = await get(EDITOR, deps({ permissions: undefined }));
    expect(await res.json()).toMatchObject({ layers: 0, styles: 0 });
  });

  it("answers zero styles and null figures without a stats service", async () => {
    const res = await get(ADMIN, deps({ stats: undefined }));
    expect(await res.json()).toMatchObject({
      styles: 0,
      users: null,
      storageBytes: null,
      jobs: null,
      firstSteps: null,
    });
  });
});
