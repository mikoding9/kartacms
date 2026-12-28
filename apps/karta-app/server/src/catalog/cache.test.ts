import { describe, expect, it, vi } from "vitest";
import {
  type CachedLayer,
  CatalogCache,
  type CatalogSnapshot,
  permissionsByTeam,
} from "./cache.js";

function snapshotWith(...slugs: string[]): CatalogSnapshot {
  const layers = slugs.map((slug) => ({ id: slug, slug }) as CachedLayer);
  return {
    layersById: new Map(layers.map((l) => [l.id, l])),
    layersBySlug: new Map(layers.map((l) => [l.slug, l])),
    defaultStyles: new Map(),
    stylesByLayer: new Map(),
    basemaps: [],
    spriteSets: [],
    fonts: [],
    mapsById: new Map(),
    mapsBySlug: new Map(),
    apiKeysByHash: new Map(),
    permissionsByTeam: new Map(),
    remoteSecrets: new Map(),
  };
}

/** A cache over a fake catalog whose loads can be held open. */
function harness() {
  let time = 0;
  let catalog = snapshotWith("a");
  let loads = 0;
  let gate: Promise<void> | undefined;
  const cache = new CatalogCache({
    ttlMs: 60_000,
    now: () => time,
    load: async () => {
      loads++;
      const seen = catalog; // What the database held when the read began.
      await gate;
      return seen;
    },
  });
  return {
    cache,
    loads: () => loads,
    advance: (ms: number) => {
      time += ms;
    },
    setCatalog: (s: CatalogSnapshot) => {
      catalog = s;
    },
    hold: () => {
      let release!: () => void;
      gate = new Promise((r) => {
        release = r;
      });
      return () => {
        gate = undefined;
        release();
      };
    },
  };
}

describe("CatalogCache (D-044)", () => {
  it("answers from memory while fresh: no load per request", async () => {
    const h = harness();
    await h.cache.start();
    for (let i = 0; i < 100; i++) await h.cache.layerBySlug("a");
    expect(h.loads()).toBe(1);
  });

  it("reloads after the TTL, as the safety net", async () => {
    const h = harness();
    await h.cache.start();
    h.setCatalog(snapshotWith("a", "b"));
    h.advance(59_999);
    expect(await h.cache.layerBySlug("b")).toBeUndefined();
    h.advance(1);
    expect(await h.cache.layerBySlug("b")).toBeDefined();
    expect(h.loads()).toBe(2);
  });

  it("reloads on invalidation, and readers wait for it", async () => {
    const h = harness();
    await h.cache.start();
    h.setCatalog(snapshotWith());
    h.cache.invalidate();
    expect(await h.cache.layerBySlug("a")).toBeUndefined();
  });

  it("coalesces concurrent reloads", async () => {
    const h = harness();
    await h.cache.start();
    const release = h.hold();
    h.cache.invalidate();
    const reads = Promise.all([h.cache.current(), h.cache.current(), h.cache.current()]);
    release();
    await reads;
    expect(h.loads()).toBe(2);
  });

  it("loads again when a change lands during a load", async () => {
    const h = harness();
    await h.cache.start();
    const release = h.hold();
    h.cache.invalidate();
    const early = h.cache.current(); // Load 2 starts and reads the old catalog...
    h.setCatalog(snapshotWith("a", "late")); // ...then a write commits and notifies.
    h.cache.invalidate();
    release();
    expect(await h.cache.layerBySlug("late")).toBeDefined();
    expect(h.loads()).toBe(3);
    await early;
  });

  it("loads once in the background for signals that come together", async () => {
    const h = harness();
    await h.cache.start();
    h.cache.invalidate();
    h.cache.invalidate();
    await vi.waitFor(() => expect(h.loads()).toBe(2));
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(h.loads()).toBe(2);
  });

  it("leaves nothing for the background when someone has read since", async () => {
    const h = harness();
    await h.cache.start();
    h.cache.invalidate();
    await h.cache.current();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(h.loads()).toBe(2);
  });
});

describe("permissionsByTeam", () => {
  const layers = new Map([["l1", { attributes: [{ name: "id", type: "integer" }] }]]);

  it("counts a stored rule that makes the validator throw as invalid, and loads the rest (D-113)", () => {
    // A getter that throws stands for any validator bug on odd stored input.
    const hostile = {
      attr: "id",
      get op(): string {
        throw new Error("boom");
      },
      value: 1,
    };
    const logged: string[] = [];
    const byTeam = permissionsByTeam(
      [
        { id: "p1", teamId: "t1", layerId: "l1", rowFilter: hostile },
        { id: "p2", teamId: "t2", layerId: "l1", rowFilter: { attr: "id", op: "eq", value: 1 } },
        { id: "p3", teamId: "t3", layerId: "l1", rowFilter: null },
      ],
      layers,
      (m) => logged.push(m),
    );
    expect(byTeam.get("t1")?.get("l1")?.rowFilter).toBe("invalid");
    expect(byTeam.get("t2")?.get("l1")?.rowFilter).toEqual({ attr: "id", op: "eq", value: 1 });
    expect(byTeam.get("t3")?.get("l1")?.rowFilter).toBeNull();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("Permission p1");
  });

  it("counts an operator named like an Object.prototype member as invalid", () => {
    const byTeam = permissionsByTeam(
      [
        {
          id: "p1",
          teamId: "t1",
          layerId: "l1",
          rowFilter: { attr: "id", op: "constructor", value: 1 },
        },
      ],
      layers,
      () => {},
    );
    expect(byTeam.get("t1")?.get("l1")?.rowFilter).toBe("invalid");
  });
});
