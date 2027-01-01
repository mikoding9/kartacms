import { Hono } from "hono";
import type pg from "pg";
import { expect, it } from "vitest";
import type { CachedLayer } from "../catalog/cache.js";
import type { Db } from "../db/client.js";
import { asker, rememberAsker } from "../net/asker.js";
import { createTileService } from "./cached.js";
import { createLiveTileEngine } from "./live.js";

/** What a request for a tile of this layer asks the database, and whether its query may be stopped. */
async function asks(mode: "live" | "cached") {
  const seen: { via: string; stops: boolean }[] = [];
  const note = (via: string) => seen.push({ via, stops: asker()?.stops ?? false });
  const client = {
    query: async () => ({ rows: [] }),
    release: () => {},
  } as unknown as pg.PoolClient;
  const db = {
    execute: async () => {
      note("query");
      return { rows: [{ mode, etag: null, fresh: false, matched: false, gzipped: null }] };
    },
    $client: {
      connect: async () => {
        note("connection");
        return client;
      },
    },
  } as unknown as Db;
  const layer = {
    id: "00000000-0000-0000-0000-000000000001",
    slug: "parcels",
    mode,
    revision: 1,
    sourceSchema: "public",
    sourceTable: "parcels",
    geometryColumn: "geom",
    geometryType: "Polygon",
    srid: 4326,
    primaryKey: "id",
    attributes: [],
    minZoom: 0,
    maxZoom: 22,
  } as unknown as CachedLayer;
  const tiles = createTileService(db, createLiveTileEngine(db));
  const app = new Hono();
  app.use(rememberAsker(() => "192.0.2.1"));
  app.get("/", async (c) => {
    await tiles.tile(layer, 0, 0, 0, undefined, undefined);
    return c.text("ok");
  });
  app.onError((e) => {
    throw e;
  });
  expect((await app.request("/")).status).toBe(200);
  return seen;
}

it("stops a live tile whose visitor has left (D-250)", async () => {
  expect(await asks("live")).toEqual([{ via: "query", stops: true }]);
});

it("finishes a tile for the cache, as the next visitor gets it too (D-250)", async () => {
  expect(await asks("cached")).toEqual([
    { via: "query", stops: false },
    { via: "connection", stops: false },
  ]);
});
