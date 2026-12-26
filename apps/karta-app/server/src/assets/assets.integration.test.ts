/**
 * Sprite sets, icons and fonts on a real database (D-063, D-064), with a fake
 * job queue. Storage is a fake, or RustFS when KARTA_TEST_STORAGE=true: then
 * everything is written under a random prefix and deleted at the end.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CatalogCache, loadCatalog } from "../catalog/cache.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { ApiError } from "../errors.js";
import { createJobService } from "../jobs/service.js";
import { createStorage } from "../storage/storage.js";
import type { Storage } from "../storage/types.js";
import { type FakeQueue, fakeQueue, fakeStorage } from "../testing/fakes.js";
import { expectDocumented } from "../testing/openapi.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createFontService, type FontService } from "./fonts.js";
import { createSpriteSetService, iconKey, type SpriteSetService } from "./sprites.js";

const PUB = "http://maps.example.test/pub";
const env = process.env;
const realStorage = env.KARTA_TEST_STORAGE === "true";

const svg = (body = '<circle r="4"/>') =>
  new TextEncoder().encode(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8">${body}</svg>`,
  );
const ttf = () => new Uint8Array([0, 1, 0, 0, ...new Array(60).fill(7)]);

describe.skipIf(!adminUrl)("sprite sets, icons and fonts (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let storage: Storage;
  let queue: FakeQueue;
  let sprites: SpriteSetService;
  let fonts: FontService;
  let cache: CatalogCache;
  const written = new Set<string>();

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    db = createDb(testDb.urlFor("karta_app"), "5s");
    if (realStorage) {
      const prefix = env.KARTA_STORAGE_PREFIX ?? "";
      const base = prefix === "" || prefix.endsWith("/") ? prefix : `${prefix}/`;
      const real = createStorage(
        {
          endpoint: env.KARTA_STORAGE_ENDPOINT ?? "",
          bucket: env.KARTA_STORAGE_BUCKET ?? "",
          prefix: `${base}m3-test-${randomBytes(4).toString("hex")}/`,
          region: env.KARTA_STORAGE_REGION ?? "us-east-1",
          accessKey: env.KARTA_STORAGE_ADMIN_ACCESS_KEY || (env.KARTA_STORAGE_ACCESS_KEY ?? ""),
          secretKey: env.KARTA_STORAGE_ADMIN_SECRET_KEY || (env.KARTA_STORAGE_SECRET_KEY ?? ""),
        },
        env.KARTA_PUBLIC_STORAGE_URL ?? "",
        { requestTimeoutMs: 30_000 },
      );
      // Remember every key, so the test cleans up after itself.
      storage = {
        ...real,
        put: (key, body, options) => {
          written.add(key);
          return real.put(key, body, options);
        },
      };
    } else {
      storage = fakeStorage();
    }
    cache = new CatalogCache({
      load: () => loadCatalog(db),
      listenUrl: testDb.urlFor("karta_app"),
      ttlMs: 3_600_000,
    });
    await cache.start();
  });
  afterAll(async () => {
    if (realStorage) await Promise.all([...written].map((k) => storage.delete(k)));
    await cache?.stop();
    await db?.$client.end();
    await testDb?.drop();
  });
  beforeEach(() => {
    queue = fakeQueue();
    const jobs = createJobService(db, queue);
    sprites = createSpriteSetService(db, storage, jobs, { pubBaseUrl: PUB });
    fonts = createFontService(db, storage, jobs, {
      bundledFonts: () => ["Noto Sans Bold", "Noto Sans Regular"],
    });
  });

  const failure = (p: Promise<unknown>) =>
    p.then(
      () => "no error",
      (e: unknown) => {
        if (!(e instanceof ApiError)) throw e;
        return `${e.status} ${e.code}`;
      },
    );

  async function eventually<T>(read: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
    const deadline = Date.now() + 2000;
    for (;;) {
      const v = await read();
      if (ok(v) || Date.now() > deadline) return v;
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  it("has the seeded Default set, and creates, renames and deletes sets", async () => {
    // The routes answer these service results as they are (src/routes/assets.ts).
    expectDocumented("listSpriteSets", 200, { spriteSets: await sprites.list() });
    const [seeded] = await sprites.list();
    expect(seeded).toMatchObject({
      name: "Default",
      slug: "default",
      revision: 0,
      built: false,
      spriteUrl: null,
      icons: [],
      job: null,
    });
    expect(await failure(sprites.remove(seeded?.id ?? ""))).toBe("409 sprite_set_is_default");

    const parks = await sprites.create("Parks & Gardens");
    expectDocumented("createSpriteSet", 201, { spriteSet: parks });
    expect(parks).toMatchObject({ name: "Parks & Gardens", slug: "parks-gardens", built: false });
    expect(await failure(sprites.create("Parks & Gardens"))).toBe("409 sprite_set_name_taken");
    expect(await failure(sprites.create("Parks + Gardens"))).toBe("409 sprite_set_name_taken"); // same slug
    expect(await failure(sprites.create("Default"))).toBe("409 sprite_set_name_taken");

    const renamed = await sprites.update(parks.id, { name: "Green spaces" }, null);
    expectDocumented("updateSpriteSet", 200, { spriteSet: renamed });
    expect(renamed).toMatchObject({ name: "Green spaces", slug: "parks-gardens" });
    expect(await failure(sprites.update(parks.id, { name: "Default" }, null))).toBe(
      "409 sprite_set_name_taken",
    );
    // Recolourable by default; changing an empty set builds nothing (D-149).
    expect(parks.sdf).toBe(true);
    expect((await sprites.update(parks.id, { sdf: false }, null)).sdf).toBe(false);
    const logos = await sprites.create("Logos", false);
    expect(logos.sdf).toBe(false);
    await sprites.remove(logos.id);
    expect((await sprites.list()).map((s) => s.name)).toEqual(["Default", "Green spaces"]);

    await sprites.remove(parks.id);
    expect(await failure(sprites.remove(parks.id))).toBe("404 sprite_set_not_found");
    expect(queue.enqueued).toEqual([]); // sets alone start no builds
  });

  it("checks, stores and names icons, and starts one sprite_build per change", async () => {
    const set = await sprites.create("Icons");
    const added = await sprites.addIcons(
      set.id,
      [
        { filename: "Park Bench.svg", bytes: svg() },
        { filename: "tree.SVG", bytes: svg('<rect width="2" height="2"/>') },
      ],
      undefined,
      null,
    );
    expectDocumented("addSpriteIcons", 201, added);
    expect(added.icons.map((i) => i.name)).toEqual(["park-bench", "tree"]);
    expect(added.job).toMatchObject({ type: "sprite_build", status: "queued" });
    expect(queue.enqueued).toEqual([
      {
        task: "sprite_build",
        input: { job_id: added.job.id, sprite_set_id: set.id },
        runId: "run-1",
      },
    ]);
    // Kept as uploaded, under sprites/<set>/icons/<icon>.svg.
    const stored = await storage.get(iconKey(set.id, added.icons[0]?.id ?? ""));
    expect(new TextDecoder().decode(await stored?.bytes())).toBe(new TextDecoder().decode(svg()));
    // The same bytes come back for previews, only through the icon's own set (D-149).
    const [first] = added.icons;
    const served = await sprites.iconSvg(set.id, first?.id ?? "");
    expect(new TextDecoder().decode(await served.bytes())).toBe(new TextDecoder().decode(svg()));
    expect(await failure(sprites.iconSvg(randomUUID(), first?.id ?? ""))).toBe(
      "404 icon_not_found",
    );
    expect(await failure(sprites.iconSvg(set.id, "x"))).toBe("404 icon_not_found");
    const keys = await testDb.query(
      "karta_app",
      "select storage_key from karta.icons where sprite_set_id = $1",
      [set.id],
    );
    expect(keys.rows.map((r) => r.storage_key).sort()).toEqual(
      added.icons.map((i) => iconKey(set.id, i.id)).sort(),
    );

    const named = await sprites.addIcons(
      set.id,
      [{ filename: "x.svg", bytes: svg() }],
      "bin_2",
      null,
    );
    expect(named.icons[0]?.name).toBe("bin_2");

    // Turning recolouring off rebuilds the set; saying the same again does not (D-149).
    const queued = queue.enqueued.length;
    const plain = await sprites.update(set.id, { sdf: false }, null);
    expect(plain).toMatchObject({ sdf: false, job: { type: "sprite_build", status: "queued" } });
    await sprites.update(set.id, { name: "Icons", sdf: false }, null);
    expect(queue.enqueued.length).toBe(queued + 1);

    // Refusals store nothing and start nothing.
    const before = queue.enqueued.length;
    expect(
      await failure(
        sprites.addIcons(set.id, [{ filename: "tree.svg", bytes: svg() }], undefined, null),
      ),
    ).toBe("409 icon_name_taken");
    expect(
      await failure(
        sprites.addIcons(
          set.id,
          [
            { filename: "a.svg", bytes: svg() },
            { filename: "A.svg", bytes: svg() },
          ],
          undefined,
          null,
        ),
      ),
    ).toBe("409 icon_name_taken");
    expect(
      await failure(
        sprites.addIcons(
          set.id,
          [{ filename: "evil.svg", bytes: svg("<script>x</script>") }],
          undefined,
          null,
        ),
      ),
    ).toBe("422 invalid_svg");
    expect(
      await failure(
        sprites.addIcons(
          set.id,
          [{ filename: "big.svg", bytes: new Uint8Array(256 * 1024 + 1) }],
          undefined,
          null,
        ),
      ),
    ).toBe("413 file_too_large");
    expect(
      await failure(
        sprites.addIcons(set.id, [{ filename: "a.png", bytes: svg() }], undefined, null),
      ),
    ).toBe("422 invalid_svg");
    expect(
      await failure(
        sprites.addIcons(
          set.id,
          [
            { filename: "a.svg", bytes: svg() },
            { filename: "b.svg", bytes: svg() },
          ],
          "one",
          null,
        ),
      ),
    ).toBe("400 invalid_body");
    expect(
      await failure(
        sprites.addIcons(set.id, [{ filename: "a.svg", bytes: svg() }], "Bad Name", null),
      ),
    ).toBe("400 invalid_body");
    expect(queue.enqueued.length).toBe(before);

    const tree = added.icons[1]?.id ?? "";
    const renamed = await sprites.renameIcon(set.id, tree, "oak", null);
    expectDocumented("renameSpriteIcon", 200, renamed);
    expect(renamed.icon.name).toBe("oak");
    expect(renamed.job.type).toBe("sprite_build");
    expect(await failure(sprites.renameIcon(set.id, tree, "park-bench", null))).toBe(
      "409 icon_name_taken",
    );
    const removed = await sprites.removeIcon(set.id, tree, null);
    expectDocumented("deleteSpriteIcon", 200, removed);
    expect(removed.job.type).toBe("sprite_build");
    expect(await failure(sprites.removeIcon(set.id, tree, null))).toBe("404 icon_not_found");

    const sets = await sprites.list();
    expectDocumented("listSpriteSets", 200, { spriteSets: sets });
    const [listed] = sets.filter((s) => s.id === set.id);
    expect(listed?.icons.map((i) => i.name)).toEqual(["bin_2", "park-bench"]);
    expect(listed?.job?.id).toBe(removed.job.id); // the latest build
  });

  it("uses the set's own id in keys and payloads when the URL has it in capitals", async () => {
    const set = await sprites.create("Capitals");
    const capitals = set.id.toUpperCase();
    expect(capitals).not.toBe(set.id);
    const added = await sprites.addIcons(
      capitals,
      [{ filename: "tree.svg", bytes: svg() }],
      undefined,
      null,
    );
    const iconId = added.icons[0]?.id ?? "";
    const { rows } = await testDb.query(
      "karta_app",
      "select storage_key from karta.icons where id = $1",
      [iconId],
    );
    expect(rows).toEqual([{ storage_key: iconKey(set.id, iconId) }]);
    expect(await storage.head(iconKey(set.id, iconId))).not.toBeNull();

    await sprites.renameIcon(capitals, iconId, "oak", null);
    await sprites.update(capitals, { sdf: false }, null);
    await sprites.removeIcon(capitals, iconId, null);
    expect(queue.enqueued).toHaveLength(4);
    expect(queue.enqueued.map((e) => e.input.sprite_set_id)).toEqual(Array(4).fill(set.id));
    await sprites.remove(capitals);
    expect(await failure(sprites.remove(set.id))).toBe("404 sprite_set_not_found");
  });

  it("puts built sets in the catalog snapshot when the worker's NOTIFY arrives", async () => {
    const set = await sprites.create("Built");
    // What sprite_build does in its completing transaction.
    await testDb.query(
      "karta_worker",
      `update karta.sprite_sets set storage_prefix = $2, revision = revision + 1 where id = $1;`,
      [set.id, `sprites/${set.id}/builds/b1`],
    );
    await testDb.query("karta_worker", "select pg_notify('karta_catalog', $1)", [
      JSON.stringify({ entity: "sprite_set", id: set.id, action: "update" }),
    ]);
    const snapshot = await eventually(
      () => cache.current(),
      (s) => s.spriteSets.some((x) => x.id === set.id),
    );
    expect(snapshot.spriteSets.find((x) => x.id === set.id)).toEqual({
      id: set.id,
      slug: "built",
      revision: 1,
      storagePrefix: `sprites/${set.id}/builds/b1`,
    });
    const builtSets = await sprites.list();
    expectDocumented("listSpriteSets", 200, { spriteSets: builtSets });
    const [json] = builtSets.filter((s) => s.id === set.id);
    expect(json).toMatchObject({ built: true, spriteUrl: `${PUB}/sprites/built/1/sprite` });
    // Sets without a build are not in the snapshot.
    expect(snapshot.spriteSets.some((x) => x.slug === "default")).toBe(false);
  });

  it("uploads fonts, starts glyph_build, and lists the bundled ones first", async () => {
    const uploaded = await fonts.upload({ filename: "OpenSans-Semibold.ttf", bytes: ttf() }, null);
    expectDocumented("uploadFont", 201, uploaded);
    const { font, job } = uploaded;
    expect(font).toMatchObject({
      name: null,
      builtIn: false,
      status: "pending",
      error: null,
      filename: "OpenSans-Semibold.ttf",
    });
    expect(font.job?.id).toBe(job.id);
    // The Jobs page says which font it is, also to those who only see their own jobs.
    const listed = await createJobService(db, queue).list({}, "system");
    expect(listed.jobs.find((j) => j.id === job.id)?.subject).toBe("OpenSans-Semibold.ttf");
    expect(queue.enqueued).toEqual([
      { task: "glyph_build", input: { job_id: job.id, font_id: font.id }, runId: "run-1" },
    ]);
    const source = await storage.get(`fonts/${font.id}/source.ttf`);
    expect((await source?.bytes())?.byteLength).toBe(ttf().byteLength);

    const list = await fonts.list();
    expectDocumented("listFonts", 200, { fonts: list });
    expect(list.map((f) => [f.name, f.builtIn, f.status])).toEqual([
      ["Noto Sans Bold", true, "ready"],
      ["Noto Sans Regular", true, "ready"],
      [null, false, "pending"],
    ]);
    expect(list[0]).toEqual({
      id: null,
      name: "Noto Sans Bold",
      builtIn: true,
      status: "ready",
      error: null,
      filename: null,
      job: null,
    });

    expect(await failure(fonts.upload({ filename: "a.woff", bytes: ttf() }, null))).toBe(
      "415 unsupported_font",
    );
    expect(
      await failure(
        fonts.upload(
          { filename: "a.ttf", bytes: new TextEncoder().encode("not a font at all") },
          null,
        ),
      ),
    ).toBe("415 unsupported_font");
    expect(
      await failure(
        fonts.upload({ filename: "a.otf", bytes: new Uint8Array(20 * 1024 * 1024 + 1) }, null),
      ),
    ).toBe("413 file_too_large");
    expect(queue.enqueued).toHaveLength(1);

    // The worker finishes it; the snapshot then has it, and loses it on delete.
    await testDb.query(
      "karta_worker",
      `update karta.fonts set name = 'Open Sans Semibold', status = 'ready', storage_prefix = $2 where id = $1`,
      [font.id, `fonts/${font.id}/builds/g1`],
    );
    await testDb.query("karta_worker", "select pg_notify('karta_catalog', $1)", [
      JSON.stringify({ entity: "font", id: font.id, action: "update" }),
    ]);
    const snapshot = await eventually(
      () => cache.current(),
      (s) => s.fonts.length === 1,
    );
    expect(snapshot.fonts).toEqual([
      {
        id: font.id,
        name: "Open Sans Semibold",
        sourceKey: `fonts/${font.id}/source.ttf`,
        storagePrefix: `fonts/${font.id}/builds/g1`,
      },
    ]);

    await fonts.remove(font.id ?? "");
    expect(await failure(fonts.remove(font.id ?? ""))).toBe("404 font_not_found");
    expect(await failure(fonts.remove("Noto Sans Bold"))).toBe("404 font_not_found");
    const after = await eventually(
      () => cache.current(),
      (s) => s.fonts.length === 0,
    );
    expect(after.fonts).toEqual([]);
  });
});
