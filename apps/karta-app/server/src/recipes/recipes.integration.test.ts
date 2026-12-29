/**
 * Layers made from other layers over PostgreSQL (D-253): the API, the runs through the
 * schedule's runner, and what the rest of the server does with such a layer. The Python
 * worker's part is played by `made` (a new layer) and `finish` (a run). Who may call what
 * at all is in auth/matrix.integration.test.ts.
 */
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import pg, { type Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuditService } from "../audit/service.js";
import type { CurrentUser } from "../auth/guard.js";
import type { TaskContext } from "../background/tasks.js";
import { loadCatalog } from "../catalog/cache.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { apiCaller } from "../mcp/call.js";
import { TOOLS } from "../mcp/tools.js";
import { parseAllowPrivate } from "../net/addresses.js";
import { createDownloader } from "../net/safe-fetch.js";
import { ogcRoutes } from "../routes/ogc.js";
import { createScheduleRunner } from "../schedules/runner.js";
import { createSecretBox } from "../secrets.js";
import { addUploadLayer, givePermission, TEST_APP_URL, testApi } from "../testing/api.js";
import { addPerson, addTeam, type TestTeam } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createTileService } from "../tiles/cached.js";
import { createLiveTileEngine } from "../tiles/live.js";

const RULE = { attr: "region", op: "eq", value: "West" };
const BUFFER = { tool: "buffer", distance: 100 };

interface View {
  recipe: { source: string; steps: Record<string, unknown>[] };
  sources: { id: string; title: string | null; readable: boolean; current: boolean }[];
  stopped: string | null;
  owner: { id: string } | null;
  follow: boolean;
  current: boolean;
  lastRun: { status: string; error: string | null } | null;
}

describe.skipIf(!adminUrl)("layers made from others (integration, D-253)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let api: ReturnType<typeof testApi>;
  let planners: TestTeam;
  let others: TestTeam;
  let admin: CurrentUser;
  /** Publishers: two in Planners, one in Others. */
  let mia: CurrentUser;
  let pia: CurrentUser;
  let otto: CurrentUser;
  /** In Planners too. */
  let ed: CurrentUser;
  let vic: CurrentUser;

  const sql = async (text: string, params?: unknown[]) =>
    (await testDb.query("superuser", text, params)).rows;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    planners = await addTeam(testDb, "Planners");
    others = await addTeam(testDb, "Others");
    admin = await addPerson(testDb, "Ada", "admin");
    mia = await addPerson(testDb, "Mia", "publisher", [planners]);
    pia = await addPerson(testDb, "Pia", "publisher", [planners]);
    otto = await addPerson(testDb, "Otto", "publisher", [others]);
    ed = await addPerson(testDb, "Ed", "editor", [planners]);
    vic = await addPerson(testDb, "Vic", "viewer", [planners]);
    db = createDb(testDb.urlFor("karta_app"), "10s");
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });
  beforeEach(async () => {
    api = testApi(db);
    await sql("delete from karta.layer_schedules");
  });

  async function ask<T = Record<string, unknown>>(
    user: CurrentUser | string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; text: string; json: T & { error?: string } }> {
    const res = await api.app.request(`/api${path}`, {
      method,
      headers: {
        ...(typeof user === "string"
          ? { authorization: `Bearer ${user}` }
          : { "x-test-user": user.id, origin: TEST_APP_URL }),
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, text, json: text ? JSON.parse(text) : undefined };
  }

  /** A layer that Planners read, export and manage. */
  async function layer(
    actions: Parameters<typeof givePermission>[3] = ["read", "export", "write", "manage"],
    team = planners,
  ): Promise<string> {
    const { id } = await addUploadLayer(testDb);
    if (actions.length > 0) await givePermission(testDb, team.id, id, actions);
    return id;
  }

  const recipeFrom = (source: string, ...steps: Record<string, unknown>[]) => ({
    version: 1,
    source,
    steps,
  });

  /** What the worker writes with a new layer: made an hour ago, unless told otherwise. */
  async function made(
    sources: string[],
    values: Record<string, unknown> = {},
    owner: CurrentUser = mia,
  ): Promise<string> {
    const id = await layer();
    const [source = "", ...rest] = sources;
    const state = await sql(
      "select coalesce(jsonb_object_agg(id, revision), '{}') as state from karta.layers where id = any($1)",
      [sources],
    );
    const all = {
      layer_id: id,
      recipe: JSON.stringify(
        recipeFrom(
          source,
          ...rest.map((l) => ({
            tool: "select",
            keep: "matching",
            layer: l,
            relation: "intersects",
          })),
        ),
      ),
      owner_id: owner.id,
      source_state: JSON.stringify(state[0].state),
      made_at: new Date(Date.now() - 3_600_000),
      bytes: 100,
      ...values,
    };
    const names = Object.keys(all);
    await sql(
      `insert into karta.recipes (${names.join(", ")}) values (${names.map((_, i) => `$${i + 1}`).join(", ")})`,
      Object.values(all),
    );
    await sql(
      `insert into karta.recipe_sources (layer_id, source_layer_id, title)
       select $1, id, title from karta.layers where id = any($2)`,
      [id, sources],
    );
    await sql("insert into karta.layer_schedules (layer_id, set_by) values ($1, $2)", [
      id,
      owner.id,
    ]);
    return id;
  }

  const recipe = async (id: string) =>
    (await sql("select * from karta.recipes where layer_id = $1", [id]))[0];
  const schedule = async (id: string) =>
    (await sql("select * from karta.layer_schedules where layer_id = $1", [id]))[0];
  const jobsOf = (id: string) =>
    sql(
      "select * from karta.jobs where layer_id = $1 and type = 'recipe_run' order by created_at",
      [id],
    );
  const change = (id: string) =>
    sql("update karta.layers set revision = revision + 1 where id = $1", [id]);

  const parts = () => ({
    db,
    queue: api.queue,
    hostKey: (host: string) => host,
    downloader: createDownloader({
      timeoutMs: 1000,
      maxBytes: 1024,
      allowPrivate: parseAllowPrivate(""),
    }),
    uploads: api.uploads,
    registry: api.registry,
    jobs: api.jobs,
    secrets: createSecretBox({ key: Buffer.alloc(32, 7) }),
    audit: createAuditService(db),
    log: () => {},
  });
  const runner = () => createScheduleRunner(parts());

  /** A round, and the runs it sent to Hatchet. */
  async function round(by = runner()): Promise<void> {
    const before = api.queue.enqueued.length;
    await by.round();
    const sent = api.queue.enqueued.slice(before).filter((e) => e.task === "app_schedule_run");
    for (const { input, runId } of sent) {
      const context: TaskContext = { runId, retries: 0, signal: new AbortController().signal };
      await by.run(input, context);
    }
  }

  /** The worker's end of a run. */
  async function finish(id: string, status = "succeeded"): Promise<void> {
    await sql(
      `update karta.jobs set status = $2::karta.job_status, finished_at = now()
       where layer_id = $1 and type = 'recipe_run' and finished_at is null`,
      [id, status],
    );
  }

  describe("checking", () => {
    const check = (user: CurrentUser, r: unknown, layerId?: string) =>
      ask<{
        steps: { geometryFamily: string }[];
        problems: { step: number | null; message: string }[];
        sources: { id: string }[];
      }>(user, "POST", "/recipes/check", { recipe: r, layerId });

    it("says what each step gives, and of which layers", async () => {
      const source = await layer();
      const { status, json } = await check(mia, recipeFrom(source, BUFFER));
      expect(status).toBe(200);
      expect(json.problems).toEqual([]);
      expect(json.steps.map((s) => s.geometryFamily)).toEqual(["point", "polygon"]);
      expect(json.sources.map((s) => s.id)).toEqual([source]);
    });

    it("answers a layer one can't open like one that isn't there", async () => {
      const [secret, open] = [await layer(), await layer(["read", "export"], others)];
      const answer = async (id: string) => {
        const { text } = await check(
          otto,
          recipeFrom(open, { tool: "select", keep: "matching", layer: id, relation: "intersects" }),
        );
        return text.replaceAll(id, "ID");
      };
      const told = await answer(secret);
      expect(told).toBe(await answer(randomUUID()));
      expect(JSON.parse(told).problems).toHaveLength(1);
      // Nor does a circle through it tell.
      const over = await made([secret]);
      expect(await answer(over)).toBe(told);
    });

    it("refuses a source with a row rule, and one the person may not export", async () => {
      const [ruled, unexported] = [await layer(), await layer(["read"])];
      await givePermission(testDb, others.id, ruled, ["read"], RULE);
      for (const user of [mia, admin]) {
        const { json } = await check(user, recipeFrom(ruled));
        expect(json.problems[0]?.message).toMatch(/only some of its features/);
      }
      const { json } = await check(mia, recipeFrom(unexported));
      expect(json.problems[0]?.message).toMatch(/may export it/);
      expect((await check(admin, recipeFrom(unexported))).json.problems).toEqual([]);
    });
  });

  describe("making one", () => {
    const create = (user: CurrentUser | string, r: unknown, teamId: string | null = planners.id) =>
      ask<{ job: { id: string } }>(user, "POST", "/recipes", { title: "Near", teamId, recipe: r });

    it("records a job with the recipe and its owner, for publishers in the team", async () => {
      const source = await layer();
      const { status, json } = await create(mia, recipeFrom(source, BUFFER));
      expect(status).toBe(202);
      const [job] = await sql("select * from karta.jobs where id = $1", [json.job.id]);
      expect(job).toMatchObject({ type: "recipe_run", created_by: mia.id, layer_id: null });
      expect(job.payload).toMatchObject({
        owner_id: mia.id,
        team_id: planners.id,
        title: "Near",
        follow: true,
        recipe: { source, steps: [BUFFER] },
      });
      expect(job.payload.max_bytes).toBeUndefined();
      expect(api.queue.enqueued.at(-1)?.task).toBe("recipe_run");
      const [entry] = await sql(
        "select actor_id, title from karta.audit_events where action = 'recipe.create' order by at desc limit 1",
      );
      expect(entry).toEqual({ actor_id: mia.id, title: "Near" });

      const refused = async (user: CurrentUser) => (await create(user, recipeFrom(source))).json;
      expect((await refused(otto)).error).toBe("not_in_team");
      expect((await refused(ed)).error).toBe("ability_required");
      expect((await refused(vic)).error).toBe("ability_required");
    });

    it("needs a key that writes; one that reads may check", async () => {
      const source = await layer();
      const key = async (access: "read" | "write") =>
        (
          await api.apiKeys.createPersonalKey(
            { name: access, access, expiresAt: new Date(Date.now() + 86_400_000) },
            mia.id,
          )
        ).secret;
      const [reads, writes] = [await key("read"), await key("write")];
      expect((await create(reads, recipeFrom(source))).json.error).toBe("key_read_only");
      expect(
        (await ask(reads, "POST", "/recipes/check", { recipe: recipeFrom(source) })).status,
      ).toBe(200);
      expect((await create(writes, recipeFrom(source))).status).toBe(202);
    });

    it("says what is wrong, and never the title of what the person can't open", async () => {
      const secret = await layer();
      await sql("update karta.layers set title = 'Hidden nests' where id = $1", [secret]);
      const { status, json, text } = await create(otto, recipeFrom(secret), others.id);
      expect([status, json.error]).toEqual([422, "invalid_recipe"]);
      expect(json).toMatchObject({ problems: [{ step: 0, message: expect.any(String) }] });
      expect(text).not.toContain("Hidden nests");
    });

    it("gives the job the room that is left, and none without any", async () => {
      const [source, full] = [await layer(), await made([await layer()], { bytes: 700 }, pia)];
      api = testApi(db, { userStorageMaxBytes: 1000 });
      const used = async () => (await ask<{ used: number }>(pia, "GET", "/me/storage")).json.used;
      expect(await used()).toBe(700);
      const { json } = await create(pia, recipeFrom(source));
      const [job] = await sql("select payload from karta.jobs where id = $1", [json.job.id]);
      expect(job.payload.max_bytes).toBe(300);
      await sql("update karta.jobs set status = 'failed', finished_at = now() where id = $1", [
        json.job.id,
      ]);
      await sql("update karta.recipes set bytes = 1000 where layer_id = $1", [full]);
      expect((await create(pia, recipeFrom(source))).json.error).toBe("storage_limit");
      await sql("delete from karta.recipes where layer_id = $1", [full]);
    });

    it("tries a failed first run again only with the rights of then", async () => {
      const source = await layer();
      const { json } = await create(mia, recipeFrom(source));
      const path = `/jobs/${json.job.id}/retry`;
      const fail = () =>
        sql("update karta.jobs set status = 'failed', finished_at = now() where id = $1", [
          json.job.id,
        ]);
      await fail();
      expect((await ask(pia, "POST", path)).status).toBeGreaterThanOrEqual(400);
      expect((await ask(mia, "POST", path)).status).toBeLessThan(300);
      await fail();
      await sql("delete from karta.permissions where layer_id = $1 and action = 'export'", [
        source,
      ]);
      expect((await ask(mia, "POST", path)).json.error).toBe("invalid_recipe");
    });

    it("shows its title in the jobs list to who made it, and to nobody else in the team", async () => {
      const { json } = await create(mia, recipeFrom(await layer()));
      const list = async (user: CurrentUser) => (await ask(user, "GET", "/jobs?limit=100")).text;
      expect(await list(mia)).toContain(json.job.id);
      expect(await list(mia)).toContain("Near");
      expect(await list(pia)).not.toContain(json.job.id);
      expect(await list(admin)).toContain(json.job.id);
    });
  });

  describe("reading and changing", () => {
    const get = (user: CurrentUser, id: string) => ask<View>(user, "GET", `/layers/${id}/recipe`);
    const put = (user: CurrentUser, id: string, body: unknown) =>
      ask<View>(user, "PUT", `/layers/${id}/recipe`, body);

    it("hides a source the reader can't open, and what the recipe says of it", async () => {
      const [open, secret] = [await layer(), await layer([])];
      await sql("update karta.layers set title = 'Hidden nests' where id = $1", [secret]);
      const steps = [
        {
          tool: "join",
          layer: secret,
          relation: "intersects",
          where: { attr: "region", op: "eq", value: "West" },
          take: [{ field: "name", as: "taken" }],
          stats: [{ op: "max", field: "region", as: "most" }],
        },
      ];
      const id = await made(
        [open, secret],
        { recipe: JSON.stringify(recipeFrom(open, ...steps)) },
        admin,
      );
      const { json, text } = await get(mia, id);
      for (const word of [secret, "Hidden nests", "region", "West", '"name"']) {
        expect(text.replaceAll('"name":', "")).not.toContain(word);
      }
      expect(json.sources.map((s) => s.readable)).toEqual([true, false]);
      expect(json.recipe.steps[0]?.layer).toBe(json.sources[1]?.id);
      expect((await get(admin, id)).json.recipe.steps).toEqual(steps);

      // It can't run it either, nor save it as it was shown.
      const run = await ask(mia, "POST", `/layers/${id}/recipe/run`);
      expect([run.status, run.json.error]).toEqual([422, "invalid_recipe"]);
      expect(run.text).not.toContain("Hidden nests");
      expect((await put(mia, id, { recipe: json.recipe })).json.error).toBe("invalid_recipe");
      expect((await recipe(id)).owner_id).toBe(admin.id);
    });

    it("tells nothing of the main source either, nor how many features it has", async () => {
      const secret = await layer([]);
      const steps = [
        { tool: "filter", where: { attr: "region", op: "eq", value: "West" } },
        { tool: "dissolve", by: [], stats: [{ op: "max", field: "region", as: "most" }] },
      ];
      const id = await made(
        [secret],
        { recipe: JSON.stringify(recipeFrom(secret, ...steps)), step_counts: "[4711, 12, 1]" },
        admin,
      );
      const { status, text } = await get(mia, id);
      expect(status).toBe(200);
      for (const word of [secret, "region", "West", "4711"]) expect(text).not.toContain(word);
      expect((await get(admin, id)).text).toContain("4711");
    });

    it("takes over with the rights of whoever saves it, and starts again after a stop", async () => {
      const source = await layer();
      const id = await made([source], { stopped: "no_access" });
      const { status, json } = await put(pia, id, { recipe: recipeFrom(source, BUFFER) });
      // The layer has points, and this gives areas.
      expect([status, json.error]).toEqual([422, "geometry_changes"]);
      const keep = { tool: "filter", where: { attr: "region", op: "eq", value: "West" } };
      const saved = await put(pia, id, { recipe: recipeFrom(source, keep) });
      expect(saved.status).toBe(200);
      expect(saved.json).toMatchObject({ stopped: null, current: false });
      expect((await recipe(id)).owner_id).toBe(pia.id);
      expect(await schedule(id)).toMatchObject({ run_by_hand: true, set_by: pia.id });
      expect((await schedule(id)).run_requested_at).not.toBeNull();
    });

    it("keeps a layer to its kind of shapes, several kinds being one too", async () => {
      const [points, mixed] = [await layer(), await layer()];
      await sql("update karta.layers set geometry_type = 'Geometry' where id = $1", [mixed]);
      const [ofPoints, ofMixed] = [await made([points]), await made([mixed])];
      await sql("update karta.layers set geometry_type = 'Geometry' where id = $1", [ofMixed]);
      const save = async (id: string, r: unknown) => {
        const { status, json } = await put(mia, id, { recipe: r });
        const check = await ask<{ problems: { message: string }[] }>(
          mia,
          "POST",
          "/recipes/check",
          { recipe: r, layerId: id },
        );
        const words = check.json.problems.map((p) => p.message).join(" ");
        return [status, json.error, /Make a new layer/.test(words)];
      };
      const refused = [422, "geometry_changes", true];
      expect(await save(ofMixed, recipeFrom(mixed, BUFFER))).toEqual(refused);
      expect(await save(ofMixed, recipeFrom(points))).toEqual(refused);
      expect(await save(ofPoints, recipeFrom(mixed))).toEqual(refused);
      expect((await recipe(ofMixed)).recipe.source).toBe(mixed);
      const keep = { tool: "filter", where: { attr: "region", op: "eq", value: "West" } };
      expect(await save(ofMixed, recipeFrom(mixed, keep))).toEqual([200, undefined, false]);
      // What a wrong recipe gives is a guess, so nothing is said of it.
      const wrong = { ...keep, where: { attr: "nothing", op: "eq", value: "West" } };
      expect(await save(ofMixed, recipeFrom(points, wrong))).toEqual([
        422,
        "invalid_recipe",
        false,
      ]);
    });

    it("changes only the switch without touching whose rights count", async () => {
      const id = await made([await layer()]);
      expect((await put(pia, id, { follow: false })).json.follow).toBe(false);
      expect((await recipe(id)).owner_id).toBe(mia.id);
      expect((await schedule(id)).run_requested_at).toBeNull();
    });

    it("refuses a circle, and more than ten one on the other", async () => {
      const base = await layer();
      const first = await made([base]);
      const second = await made([first]);
      const itself = await put(mia, first, { recipe: recipeFrom(first) });
      expect(itself.text).toMatch(/made from itself/);
      const circle = await put(mia, first, { recipe: recipeFrom(second) });
      expect([circle.status, circle.json.error]).toEqual([422, "invalid_recipe"]);
      expect(circle.text).toMatch(/made from itself/);
      let last = second;
      for (let depth = 3; depth <= 10; depth++) last = await made([last]);
      const create = (source: string) =>
        ask(mia, "POST", "/recipes", {
          title: "T",
          teamId: planners.id,
          recipe: recipeFrom(source),
        });
      expect((await create(last)).text).toMatch(/At most 10/);
      // In the middle too: what is made from it counts.
      const more = await made([base]);
      expect((await put(mia, first, { recipe: recipeFrom(more) })).text).toMatch(/At most 10/);
    });

    it("lets one of two edits win that would close a circle together", async () => {
      const base = await layer();
      const [a, b] = [await made([base]), await made([base])];
      const both = await Promise.all([
        put(mia, a, { recipe: recipeFrom(b) }),
        put(pia, b, { recipe: recipeFrom(a) }),
      ]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 422]);
    });

    it("keeps one whole recipe of two saved at once, with its sources", async () => {
      const [x, y] = [await layer(), await layer()];
      const id = await made([x]);
      const both = await Promise.all([
        put(mia, id, { recipe: recipeFrom(y) }),
        put(pia, id, {
          recipe: recipeFrom(x, {
            tool: "select",
            keep: "matching",
            layer: y,
            relation: "intersects",
          }),
        }),
      ]);
      expect(both.map((r) => r.status)).toEqual([200, 200]);
      const row = await recipe(id);
      const names = [row.recipe.source, ...row.recipe.steps.map((s: { layer: string }) => s.layer)];
      const rows = await sql(
        "select source_layer_id from karta.recipe_sources where layer_id = $1",
        [id],
      );
      expect(rows.map((r) => r.source_layer_id).sort()).toEqual(names.sort());
      expect(row.owner_id).toBe(names.length === 1 ? mia.id : pia.id);
    });

    it("keeps the layer as it is, an ordinary one from then on", async () => {
      const id = await made([await layer()]);
      expect((await ask(mia, "DELETE", `/layers/${id}/recipe`)).status).toBe(204);
      expect((await get(mia, id)).json.error).toBe("recipe_not_found");
      expect(await schedule(id)).toBeUndefined();
      const add = await ask(mia, "POST", `/layers/${id}/fields`, { name: "height", type: "text" });
      expect(add.status).toBeLessThan(300);
    });

    it("goes on counting a kept layer for its owner, until it goes", async () => {
      api = testApi(db, { userStorageMaxBytes: 1000 });
      const rita = await addPerson(testDb, "Keeper", "publisher", [planners]);
      const used = async () => (await ask<{ used: number }>(rita, "GET", "/me/storage")).json.used;
      const source = await layer();
      const [id, other] = [
        await made([source], { bytes: 700 }, rita),
        await made([source], { bytes: 300 }, rita),
      ];
      expect(await used()).toBe(1000);
      // Whoever keeps it.
      expect((await ask(mia, "DELETE", `/layers/${id}/recipe`)).status).toBe(204);
      expect(await used()).toBe(1000);
      const more = await ask(rita, "POST", "/recipes", {
        title: "T",
        teamId: planners.id,
        recipe: recipeFrom(source),
      });
      expect(more.json.error).toBe("storage_limit");
      expect((await ask(rita, "DELETE", `/layers/${id}`)).status).toBeLessThan(300);
      expect(await used()).toBe(300);

      // A layer outlives the person, and then counts for nobody, like their files.
      expect((await ask(rita, "DELETE", `/layers/${other}/recipe`)).status).toBe(204);
      await sql("delete from karta.users where id = $1", [rita.id]);
      expect(await sql("select 1 from karta.kept_layers where layer_id = $1", [other])).toEqual([]);
      expect((await ask(admin, "GET", `/layers/${other}`)).status).toBe(200);
      const nobody = await made([source], { owner_id: null });
      expect((await ask(mia, "DELETE", `/layers/${nobody}/recipe`)).status).toBe(204);
      expect(await sql("select 1 from karta.kept_layers where layer_id = $1", [nobody])).toEqual(
        [],
      );
    });

    it("lists what is made from a layer, as far as the reader can open it", async () => {
      const source = await layer();
      const [open, closed] = [await made([source]), await made([source])];
      await sql("delete from karta.permissions where layer_id = $1", [closed]);
      const list = async (user: CurrentUser) =>
        (
          await ask<{ layers: { id: string }[] }>(user, "GET", `/layers/${source}/made-layers`)
        ).json.layers
          .map((l) => l.id)
          .sort();
      expect(await list(vic)).toEqual([open]);
      expect(await list(admin)).toEqual([open, closed].sort());
      expect((await ask(otto, "GET", `/layers/${source}/made-layers`)).status).toBe(404);
    });
  });

  describe("runs", () => {
    it("makes the layer again when a person asks, and settles with the job", async () => {
      const id = await made([await layer()]);
      expect((await ask(pia, "POST", `/layers/${id}/recipe/run`)).status).toBe(202);
      await round();
      const [job] = await jobsOf(id);
      expect(job.payload).toMatchObject({ owner_id: pia.id, layer_id: id });
      expect(api.queue.enqueued.at(-1)).toMatchObject({ task: "recipe_run" });
      // Not twice while it runs.
      const again = await ask<{ error: string }>(mia, "PUT", `/layers/${id}/recipe`, { run: true });
      expect([again.status, again.json.error]).toEqual([409, "layer_busy"]);
      expect((await ask(mia, "DELETE", `/layers/${id}/recipe`)).json.error).toBe("layer_busy");
      await finish(id);
      await round();
      const view = await ask<View>(mia, "GET", `/layers/${id}/recipe`);
      expect(view.json.lastRun).toMatchObject({ status: "ok", error: null });
      expect(await jobsOf(id)).toHaveLength(1);
    });

    it("follows a changed source, at most once in ten minutes", async () => {
      const source = await layer();
      const [id, off] = [await made([source]), await made([source], { follow: false })];
      await round();
      expect(await jobsOf(id)).toHaveLength(0);
      await change(source);
      await round();
      expect(await jobsOf(id)).toHaveLength(1);
      expect(await jobsOf(off)).toHaveLength(0);
      // The worker wrote what it saw; the source changes once more.
      await finish(id);
      await sql("update karta.recipes set made_at = now() where layer_id = $1", [id]);
      await round();
      await change(source);
      await round();
      expect(await jobsOf(id)).toHaveLength(1);
      await sql(
        "update karta.recipes set made_at = now() - interval '11 minutes' where layer_id = $1",
        [id],
      );
      await sql(
        "update karta.layer_schedules set last_run_at = now() - interval '11 minutes' where layer_id = $1",
        [id],
      );
      await round();
      expect(await jobsOf(id)).toHaveLength(2);
    });

    it("starts one recipe once, however many replicas look at the same time", async () => {
      const source = await layer();
      const ids = [await made([source]), await made([source]), await made([source])];
      await change(source);
      await Promise.all(Array.from({ length: 4 }, () => runner().round()));
      const sent = api.queue.enqueued.filter((e) => e.task === "app_schedule_run");
      expect(sent).toHaveLength(ids.length);
      const context = (runId: string): TaskContext => ({
        runId,
        retries: 0,
        signal: new AbortController().signal,
      });
      // And each run once, also when Hatchet gives it to two.
      await Promise.allSettled(
        sent.flatMap(({ input, runId }) => [
          runner().run(input, context(runId)),
          runner().run(input, context(runId)),
        ]),
      );
      for (const id of ids) expect(await jobsOf(id)).toHaveLength(1);
    });

    const LOST: [string, (source: string, id: string) => Promise<unknown>][] = [
      [
        "may not export a source any more",
        (source) =>
          sql("delete from karta.permissions where layer_id = $1 and action = 'export'", [source]),
      ],
      [
        "can't open a source any more",
        (source) => sql("delete from karta.permissions where layer_id = $1", [source]),
      ],
      [
        "doesn't manage the layer any more",
        (_, id) =>
          sql("delete from karta.permissions where layer_id = $1 and action = 'manage'", [id]),
      ],
      [
        "was deleted",
        async (_, id) => {
          const gone = await addPerson(testDb, `Gone${randomUUID()}`, "publisher", [planners]);
          await sql("update karta.recipes set owner_id = $2 where layer_id = $1", [id, gone.id]);
          await sql("delete from karta.users where id = $1", [gone.id]);
          expect((await recipe(id)).owner_id).toBeNull();
        },
      ],
    ];
    it.each(LOST)("stops for good when its owner %s", async (_, lose) => {
      const source = await layer();
      await sql("update karta.layers set title = 'Hidden nests' where id = $1", [source]);
      const id = await made([source]);
      await lose(source, id);
      await change(source);
      await round();
      expect(await jobsOf(id)).toHaveLength(0);
      expect(await recipe(id)).toMatchObject({ stopped: "no_access" });
      const row = await schedule(id);
      expect(row.last_status).toBe("failed");
      expect(row.last_error).toMatch(/^This recipe has stopped/);
      expect(row.last_error).not.toContain("Hidden nests");
      const [entry] = await sql(
        "select details from karta.audit_events where entity_id = $1 and action = 'recipe.stop'",
        [id],
      );
      expect(entry.details).toMatchObject({ reason: "no_access" });
      await sql("update karta.layer_schedules set last_run_at = null where layer_id = $1", [id]);
      await round();
      expect((await schedule(id)).run_id).toBeNull();
      // Someone who has the rights starts it again.
      expect((await ask(admin, "POST", `/layers/${id}/recipe/run`)).status).toBe(202);
      await round();
      expect(await jobsOf(id)).toHaveLength(1);
    });

    it("runs by the clock too, and never for a stopped one", async () => {
      const [id, stopped] = [
        await made([await layer()]),
        await made([await layer()], { stopped: "row_rule" }),
      ];
      const url = `/layers/${id}/schedule`;
      expect((await ask(mia, "PUT", url, { every: "day", atHour: 3 })).status).toBe(200);
      const address = { every: "day", atHour: 3, url: "https://data.example/a.geojson" };
      expect((await ask(mia, "PUT", url, address)).json.error).toBe("layer_has_recipe");
      await sql(
        "update karta.layer_schedules set every = 'day', next_run_at = now() - interval '1 minute'",
      );
      await round();
      expect(await jobsOf(id)).toHaveLength(1);
      expect(await jobsOf(stopped)).toHaveLength(0);
      expect((await schedule(stopped)).run_id).toBeNull();
    });

    it("has a clock without times, and a pause that also holds what follows", async () => {
      const source = await layer();
      const id = await made([source]);
      const save = (body: Record<string, unknown>) =>
        ask<{ schedule: { every: string | null; enabled: boolean; nextRunAt: string | null } }>(
          mia,
          "PUT",
          `/layers/${id}/schedule`,
          body,
        );
      const paused = await save({ every: null, enabled: false });
      expect(paused.status).toBe(200);
      expect(paused.json.schedule).toMatchObject({ every: null, enabled: false, nextRunAt: null });
      await change(source);
      await round();
      expect(await jobsOf(id)).toHaveLength(0);
      const on = await save({ every: null });
      expect(on.json.schedule).toMatchObject({ every: null, enabled: true, nextRunAt: null });
      await round();
      expect(await jobsOf(id)).toHaveLength(1);
      await finish(id);
      await round();
      const url = "https://data.example/a.geojson";
      expect((await save({ every: null, url })).json.error).toBe("layer_has_recipe");
    });

    it("keeps a run that someone asked for when the times are saved", async () => {
      const save = (id: string, body: unknown) => ask(mia, "PUT", `/layers/${id}/schedule`, body);
      const asked = await made([await layer()]);
      await ask(mia, "POST", `/layers/${asked}/recipe/run`);
      expect((await save(asked, { every: "day", atHour: 3, enabled: false })).status).toBe(200);
      expect(await schedule(asked)).toMatchObject({ run_by_hand: true, enabled: false });
      await round();
      expect(await jobsOf(asked)).toHaveLength(1);
      // Also when it has been sent and waits for its turn: that one is gone, and comes again.
      const sent = await made([await layer()]);
      await ask(mia, "POST", `/layers/${sent}/recipe/run`);
      const by = runner();
      await by.round();
      const run = api.queue.enqueued.at(-1);
      expect((await save(sent, { every: null })).status).toBe(200);
      const context = { runId: run?.runId ?? "", retries: 0, signal: new AbortController().signal };
      expect(await by.run(run?.input ?? {}, context)).toEqual({ outcome: "gone" });
      await round();
      expect(await jobsOf(sent)).toHaveLength(1);
      // What a changed source asked for is held by a pause, and not by other times.
      const source = await layer();
      const follows = await made([source]);
      const want = () =>
        sql(
          "update karta.layer_schedules set run_requested_at = now(), run_by_hand = false where layer_id = $1",
          [follows],
        );
      await want();
      await save(follows, { every: "week" });
      expect((await schedule(follows)).run_requested_at).not.toBeNull();
      await save(follows, { every: "week", enabled: false });
      expect((await schedule(follows)).run_requested_at).toBeNull();
      // Unless a person asked for it too.
      await save(follows, { every: "week" });
      await want();
      await ask(mia, "POST", `/layers/${follows}/recipe/run`);
      await save(follows, { every: "week", enabled: false });
      expect((await schedule(follows)).run_requested_at).not.toBeNull();
    });

    it("goes on with the build that the worker recorded for a published layer", async () => {
      const id = await made([await layer()]);
      await ask(mia, "POST", `/layers/${id}/recipe/run`);
      await round();
      const [build] = await sql(
        `insert into karta.jobs (type, status, layer_id, payload)
         values ('vector_tile_build', 'queued', $1, '{}') returning id`,
        [id],
      );
      await sql("update karta.jobs set result = $2 where layer_id = $1 and type = 'recipe_run'", [
        id,
        JSON.stringify({ rebuild_job_id: build.id }),
      ]);
      await finish(id);
      await round();
      expect(await schedule(id)).toMatchObject({ job_id: build.id, last_status: "running" });
    });

    it("fails, and goes on another time, without room for the owner", async () => {
      const rita = await addPerson(testDb, "Rita", "publisher", [planners]);
      const source = await layer();
      const id = await made([source], { bytes: 100 }, rita);
      const other = await made([source], { bytes: 900, follow: false }, rita);
      api = testApi(db, { userStorageMaxBytes: 1000 });
      const limited = createScheduleRunner({ ...parts(), userStorageMaxBytes: 1000 });
      await change(source);
      await round(limited);
      expect((await jobsOf(id))[0].payload.max_bytes).toBe(100);
      await finish(id);
      await round(limited);
      await sql("update karta.recipes set bytes = 1000 where layer_id = $1", [other]);
      await sql("update karta.layer_schedules set last_run_at = null where layer_id = $1", [id]);
      await round(limited).catch(() => {});
      expect(await schedule(id)).toMatchObject({ last_status: "failed" });
      expect((await schedule(id)).last_error).toMatch(/person whose rights the recipe uses/);
      expect((await recipe(id)).stopped).toBeNull();
      await sql("delete from karta.recipes where layer_id = $1", [other]);
    });

    it("waits when it was made again several times just now", async () => {
      const source = await layer();
      const id = await made([source]);
      const retire = (n: number, minutes: number) =>
        sql(
          `insert into karta.retired_tables (schema_name, table_name, layer_id, retired_at)
           select 'karta_data', 'old_' || gen_random_uuid(), $1, now() - make_interval(mins => $3::int)
           from generate_series(1, $2::int)`,
          [id, n, minutes],
        );
      const run = () => ask<{ message: string }>(mia, "POST", `/layers/${id}/recipe/run`);
      // Older ones don't count, nor do two.
      await retire(5, 11);
      await retire(2, 1);
      expect((await run()).status).toBe(202);
      // The next one is there before the run's turn comes.
      await retire(1, 9);
      const refused = await run();
      expect([refused.status, refused.json.error]).toEqual([409, "made_too_often"]);
      expect(refused.json.message).toMatch(/Wait some minutes/);
      await round();
      expect(api.queue.enqueued).toEqual([]);
      expect(await jobsOf(id)).toHaveLength(0);
      expect(await schedule(id)).toMatchObject({ failures: 0, last_status: null });
      await sql(
        "update karta.retired_tables set retired_at = now() - interval '11 minutes' where layer_id = $1",
        [id],
      );
      await round();
      expect(await jobsOf(id)).toHaveLength(1);
    });

    it("is given back when the last of them comes after it was sent", async () => {
      const id = await made([await layer()]);
      await ask(mia, "POST", `/layers/${id}/recipe/run`);
      const by = runner();
      await by.round();
      const [sent] = api.queue.enqueued;
      await sql(
        `insert into karta.retired_tables (schema_name, table_name, layer_id)
         select 'karta_data', 'old_' || gen_random_uuid(), $1 from generate_series(1, 3)`,
        [id],
      );
      const context = {
        runId: sent?.runId ?? "",
        retries: 0,
        signal: new AbortController().signal,
      };
      expect(await by.run(sent?.input ?? {}, context)).toEqual({ outcome: "given_back" });
      expect(await jobsOf(id)).toHaveLength(0);
      expect(await schedule(id)).toMatchObject({ failures: 0, last_status: null, run_id: null });
      expect((await schedule(id)).run_requested_at).not.toBeNull();
    });

    it("shows the steps' counts in the job to those who can open the source", async () => {
      const [open, secret] = [await layer(), await layer([])];
      const result = JSON.stringify({
        step_counts: [4711, 3],
        repaired: 12,
        small_areas: 2,
        height_unit_assumed: true,
        bytes: 5,
      });
      const jobOf = async (source: string) => {
        const [job] = await sql(
          `insert into karta.jobs (type, status, layer_id, payload, result, finished_at)
           values ('recipe_run', 'succeeded', $1, $2, $3, now()) returning id`,
          [
            await made([source]),
            JSON.stringify({ recipe: recipeFrom(source), owner_id: mia.id }),
            result,
          ],
        );
        return job.id as string;
      };
      const [shown, hidden] = [await jobOf(open), await jobOf(secret)];
      const seen = async (user: CurrentUser, id: string) => {
        const one = await ask<{ job: { result: unknown } }>(user, "GET", `/jobs/${id}`);
        const list = await ask<{ jobs: { id: string; result: unknown }[] }>(
          user,
          "GET",
          "/jobs?limit=200",
        );
        const listed = list.json.jobs.find((job) => job.id === id)?.result;
        expect(listed).toEqual(one.json.job.result);
        return listed;
      };
      expect(await seen(pia, shown)).toEqual(JSON.parse(result));
      expect(await seen(admin, hidden)).toEqual(JSON.parse(result));
      expect(await seen(pia, hidden)).toEqual({ bytes: 5 });
      // Even whose rights it used, once they can't open it.
      expect(await seen(mia, hidden)).toEqual({ bytes: 5 });
    });

    describe("one at a time for a person with a storage limit", () => {
      const LIMIT = 1000;
      const person = () =>
        addPerson(testDb, `P${randomUUID().slice(0, 8)}`, "publisher", [planners]);
      const limited = () => createScheduleRunner({ ...parts(), userStorageMaxBytes: LIMIT });
      const create = (user: CurrentUser, source: string) =>
        ask<{ job: { id: string } }>(user, "POST", "/recipes", {
          title: "T",
          teamId: planners.id,
          recipe: recipeFrom(source),
        });
      beforeEach(() => {
        api = testApi(db, { userStorageMaxBytes: LIMIT });
      });

      it("refuses a second one that a person asks for, also of two at once", async () => {
        const rita = await person();
        const source = await layer();
        const both = await Promise.all([create(rita, source), create(rita, source)]);
        expect(both.map((r) => r.status).sort()).toEqual([202, 409]);
        const refused = both.find((r) => r.status === 409);
        expect(refused?.json.error).toBe("too_many_loads");
        const id = await made([source], {}, rita);
        const run = () => ask(rita, "POST", `/layers/${id}/recipe/run`);
        expect((await run()).json.error).toBe("too_many_loads");
        // Someone else's are not in the way.
        expect((await create(await person(), source)).status).toBe(202);
        const first = both.find((r) => r.status === 202)?.json.job.id;
        const path = `/jobs/${first}/retry`;
        await sql("update karta.jobs set status = 'failed', finished_at = now() where id = $1", [
          first,
        ]);
        expect((await create(rita, source)).status).toBe(202);
        expect((await ask(rita, "POST", path)).json.error).toBe("too_many_loads");
      });

      it("leaves people without a limit the ordinary number", async () => {
        const source = await layer();
        const statuses = async (user: CurrentUser) => [
          (await create(user, source)).status,
          (await create(user, source)).status,
        ];
        expect(await statuses(admin)).toEqual([202, 202]);
        api = testApi(db);
        expect(await statuses(await person())).toEqual([202, 202]);
      });

      it("lets a run by itself wait for a later round, which is no failure", async () => {
        const rita = await person();
        const source = await layer();
        const ids = [
          await made([source], {}, rita),
          await made([source], {}, rita),
          await made([source], {}, rita),
        ];
        await change(source);
        const by = limited();
        const total = async () => (await Promise.all(ids.map(jobsOf))).flat();
        // All three are sent before one of them has a job; two are given back.
        for (let n = 1; n <= ids.length; n++) {
          await round(by);
          const jobs = await total();
          expect(jobs).toHaveLength(n);
          expect(jobs.filter((job) => job.status === "queued")).toHaveLength(1);
          for (const id of ids) {
            const row = await schedule(id);
            expect(row.failures).toBe(0);
            expect(row.last_status).not.toBe("failed");
          }
          // Nor sent again while it has to wait.
          const sent = api.queue.enqueued.length;
          await round(by);
          expect(api.queue.enqueued).toHaveLength(sent);
          const [open] = jobs.filter((job) => job.status === "queued");
          await sql(
            "update karta.recipes set bytes = 200, made_at = now(), source_state = '{}' where layer_id = $1",
            [open.layer_id],
          );
          await finish(open.layer_id);
        }
        // Each saw what the one before took: 1000 less the other two layers.
        const given = (await total())
          .sort((a, b) => a.created_at - b.created_at)
          .map((job) => job.payload.max_bytes);
        expect(given).toEqual([800, 700, 600]);
      });
    });

    it("says nothing of the fields when the recipe no longer fits", async () => {
      const source = await layer();
      const where = { attr: "secret_height", op: "gt", value: 3 };
      const id = await made([source], {
        recipe: JSON.stringify(recipeFrom(source, { tool: "filter", where })),
      });
      await change(source);
      await round().catch(() => {});
      const row = await schedule(id);
      expect(row.last_error).toMatch(/no longer fits/);
      expect(row.last_error).not.toContain("secret_height");
      expect((await recipe(id)).stopped).toBeNull();
    });
  });

  describe("a row rule on a source", () => {
    const rule = (source: string, team = others) =>
      ask<{ madeLayers: { id: string }[] }>(
        admin,
        "PUT",
        `/layers/${source}/permissions/${team.id}`,
        { rowFilter: RULE },
      );

    it("stops what is made from it, and names it", async () => {
      const source = await layer();
      const [id, other] = [await made([source]), await made([await layer()])];
      const { status, json } = await rule(source);
      expect(status).toBe(200);
      expect(json.madeLayers.map((l) => l.id)).toEqual([id]);
      expect((await recipe(id)).stopped).toBe("row_rule");
      expect((await recipe(other)).stopped).toBeNull();
      // Nobody starts it again while the rule is there.
      expect((await ask(admin, "POST", `/layers/${id}/recipe/run`)).json.error).toBe(
        "invalid_recipe",
      );
    });

    it("names all the way down what holds its rows; those further down go on", async () => {
      const source = await layer();
      const middle = await made([source]);
      const low = await made([middle]);
      const last = await made([low, middle]);
      const secret = await made([low]);
      await sql("delete from karta.permissions where layer_id = $1", [secret]);
      const names = async (user: CurrentUser) =>
        (
          await ask<{ layers: { id: string }[] }>(user, "GET", `/layers/${source}/made-layers`)
        ).json.layers
          .map((l) => l.id)
          .sort();
      expect(await names(mia)).toEqual([middle, low, last].sort());
      const { json } = await rule(source);
      expect(json.madeLayers.map((l) => l.id).sort()).toEqual([middle, low, last, secret].sort());
      expect((await recipe(middle)).stopped).toBe("row_rule");
      for (const id of [low, last, secret]) expect((await recipe(id)).stopped).toBeNull();
      // They follow the middle one as soon as someone changes it.
      await round();
      expect(await jobsOf(low)).toHaveLength(0);
      const other = await layer();
      const save = await ask(mia, "PUT", `/layers/${middle}/recipe`, { recipe: recipeFrom(other) });
      expect(save.status).toBe(200);
      await change(middle);
      await round();
      expect(await jobsOf(low)).toHaveLength(1);
    });

    it("leaves what is further down going on when a source is deleted", async () => {
      const source = await layer();
      const middle = await made([source]);
      const low = await made([middle]);
      expect((await ask(mia, "DELETE", `/layers/${source}`)).status).toBeLessThan(300);
      expect((await recipe(middle)).stopped).toBe("source_gone");
      expect((await recipe(low)).stopped).toBeNull();
    });

    /** Whether something is waiting for a lock now. */
    const waits = async () => {
      for (let i = 0; i < 300; i++) {
        const [row] = await sql(
          `select count(*)::int as n from pg_stat_activity
           where datname = current_database() and wait_event_type = 'Lock'`,
        );
        if (row.n > 0) return true;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return false;
    };

    it("waits for a run that is writing its result, and then stops it", async () => {
      const source = await layer();
      const id = await made([source]);
      const pool = db.$client as Pool;
      const worker = await pool.connect();
      try {
        // As the worker does: the sources first, then what it writes.
        await worker.query("begin");
        await worker.query("select 1 from karta.layers where id = $1 for share", [source]);
        const { rows } = await worker.query(
          "select 1 from karta.permissions where layer_id = $1 and row_filter is not null",
          [source],
        );
        expect(rows).toEqual([]);
        let done = false;
        const stored = rule(source).then((answer) => {
          done = true;
          return answer;
        });
        expect(await waits()).toBe(true);
        expect(done).toBe(false);
        // The result still goes in: the rule holds nothing that this needs.
        await worker.query("update karta.recipes set made_at = now() where layer_id = $1", [id]);
        await worker.query("commit");
        expect((await stored).status).toBe(200);
      } finally {
        await worker.query("rollback");
        worker.release();
      }
      expect((await recipe(id)).stopped).toBe("row_rule");
    });

    it("is seen by a save that waited for it", async () => {
      const [source, first] = [await layer(), await layer()];
      const id = await made([first]);
      const client = await (db.$client as Pool).connect();
      try {
        await client.query("begin");
        await client.query("select 1 from karta.layers where id = $1 for update", [source]);
        const saved = ask(mia, "PUT", `/layers/${id}/recipe`, { recipe: recipeFrom(source) });
        expect(await waits()).toBe(true);
        await client.query(
          `insert into karta.permissions (team_id, layer_id, action, row_filter)
           values ($1, $2, 'read', $3)`,
          [others.id, source, JSON.stringify(RULE)],
        );
        await client.query("commit");
        expect((await saved).json.error).toBe("invalid_recipe");
      } finally {
        await client.query("rollback");
        client.release();
      }
    });
  });

  describe("the rest of the server", () => {
    const REFUSED = [409, "layer_has_recipe"];
    const answer = ({ status, json }: { status: number; json: { error?: string } }) => [
      status,
      json?.error,
    ];

    it("refuses every change of its data, also for an admin and through a key", async () => {
      const id = await made([await layer()]);
      const { secret } = await api.apiKeys.createPersonalKey(
        { name: "w", access: "write", expiresAt: new Date(Date.now() + 86_400_000) },
        mia.id,
      );
      const point = { type: "Point", coordinates: [1, 2] };
      const calls: [string, string, unknown?][] = [
        ["POST", `/layers/${id}/items`, { properties: { name: "C" }, geometry: point }],
        ["PATCH", `/layers/${id}/items/1`, { properties: { name: "C" } }],
        ["DELETE", `/layers/${id}/items/1`],
        ["POST", `/layers/${id}/fields`, { name: "height", type: "decimal" }],
        ["PATCH", `/layers/${id}/fields/name`, { name: "label" }],
        ["DELETE", `/layers/${id}/fields/name`],
        ["PATCH", `/layers/${id}`, { attachments: { enabled: true } }],
        [
          "POST",
          "/uploads",
          {
            filename: "new.geojson",
            size: 10,
            contentType: "application/geo+json",
            teamId: planners.id,
            replaceLayerId: id,
          },
        ],
      ];
      for (const [method, path, body] of calls) {
        for (const who of [admin, mia, secret]) {
          const res = await api.app.request(`/api${path}`, {
            method,
            headers: {
              "content-type": "application/json",
              "if-match": '"any"',
              ...(typeof who === "string"
                ? { authorization: `Bearer ${who}` }
                : { "x-test-user": who.id, origin: TEST_APP_URL }),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          });
          const json = (await res.json()) as { error?: string };
          // Some of them no key may do at all.
          const noKey = who === secret && json.error === "key_not_allowed";
          expect([res.status, json.error], `${method} ${path}`).toEqual(
            noKey ? [403, "key_not_allowed"] : REFUSED,
          );
        }
      }
    });

    it("refuses to restore an edit from before, and an import of photos", async () => {
      const id = await made([await layer()]);
      const [edit] = await sql(
        `insert into karta.feature_edits
           (layer_id, feature_id, action, before, after, before_geometry, source_table)
         select id, '1', 'update', $2, $2, ST_AsEWKB('SRID=4326;POINT(1 2)'::geometry), source_table
         from karta.layers where id = $1 returning id`,
        [
          id,
          JSON.stringify({
            type: "Feature",
            id: 1,
            properties: { karta_fid: 1, name: "Before", region: "West" },
            geometry: { type: "Point", coordinates: [1, 2] },
          }),
        ],
      );
      const restore = await ask(mia, "POST", `/layers/${id}/edits/${edit.id}/restore`, {});
      expect(answer(restore)).toEqual(REFUSED);
      const imported = await ask(mia, "POST", `/layers/${id}/attachment-imports`, {
        data: "x",
        filename: "photos.zip",
        size: 9,
        contentType: "application/zip",
      });
      expect(answer(imported)).toEqual(REFUSED);
    });

    it("says so on the layer, and gives no team the right to edit it", async () => {
      const [id, plain] = [await made([await layer()]), await layer()];
      const get = async (l: string) =>
        (await ask<{ layer: Record<string, unknown> }>(mia, "GET", `/layers/${l}`)).json.layer;
      expect(await get(id)).toMatchObject({
        hasRecipe: true,
        editBlock: "has_recipe",
        canEdit: false,
      });
      expect(await get(plain)).toMatchObject({ hasRecipe: false, editBlock: null, canEdit: true });
      const list = await ask<{ layers: { id: string; hasRecipe: boolean; editBlock: string }[] }>(
        mia,
        "GET",
        "/layers",
      );
      const listed = (l: string) => list.json.layers.find((one) => one.id === l);
      expect(listed(id)).toMatchObject({ hasRecipe: true, editBlock: "has_recipe" });
      expect(listed(plain)).toMatchObject({ hasRecipe: false, editBlock: null });
      const renamed = await ask(mia, "PATCH", `/layers/${id}`, { title: "Renamed" });
      expect(renamed.json.layer).toMatchObject({ hasRecipe: true, editBlock: "has_recipe" });
      const allowed = await ask(admin, "PUT", `/layers/${id}/permissions/${others.id}`, {
        rowFilter: null,
        write: true,
      });
      expect(answer(allowed)).toEqual([409, "not_editable"]);
    });

    it("keeps the made layer, stopped, when a source is deleted, and drops its own", async () => {
      const source = await layer();
      const id = await made([source]);
      expect((await ask(mia, "DELETE", `/layers/${source}`)).status).toBeLessThan(300);
      expect((await recipe(id)).stopped).toBe("source_gone");
      const { json } = await ask<View>(mia, "GET", `/layers/${id}/recipe`);
      expect(json.sources).toMatchObject([{ id: source, readable: false, current: false }]);
      expect(json.sources[0]?.title).not.toBeNull();
      // Its title is only for those who surely could open it.
      const other = await ask<View>(pia, "GET", `/layers/${id}/recipe`);
      expect(other.json.sources[0]?.title).toBeNull();
      expect((await ask(mia, "DELETE", `/layers/${id}`)).status).toBeLessThan(300);
      expect(await recipe(id)).toBeUndefined();
    });

    it("refuses the same through MCP, whose tools change no layer's data", async () => {
      const id = await made([await layer()]);
      const { secret } = await api.apiKeys.createPersonalKey(
        { name: "Agent", access: "write", expiresAt: new Date(Date.now() + 86_400_000) },
        mia.id,
      );
      // What every tool reaches the server with.
      const call = apiCaller(api.app, `Bearer ${secret}`, {});
      const file = { filename: "new.geojson", size: 10, contentType: "", replaceLayerId: id };
      const calls: ["POST", string, unknown][] = [
        ["POST", `/layers/${id}/items`, { properties: { name: "C" }, geometry: null }],
        ["POST", `/layers/${id}/fields`, { name: "height", type: "decimal" }],
        ["POST", "/uploads", { ...file, teamId: planners.id }],
      ];
      for (const [method, path, body] of calls) {
        await expect(call(method, path, { body }), path).rejects.toMatchObject({
          code: "layer_has_recipe",
        });
      }
      // A new tool that writes has to be thought of here.
      expect(TOOLS.filter((tool) => !tool.readOnly).map((tool) => tool.name)).toEqual([
        "save_style",
        "create_map",
        "save_map",
        "upload_file",
        "finish_upload",
        // Makes new layers only.
        "make_layer",
      ]);
      const upload = TOOLS.find((tool) => tool.name === "upload_file");
      expect(upload?.input.safeParse(file).success).toBe(false);
    });

    it("asks the database as much for its tile as for another layer's", async () => {
      const [id, plain] = [await made([await layer()]), await layer()];
      const snapshot = await loadCatalog(db);
      const app = new Hono();
      app.route(
        "/ogc",
        ogcRoutes({
          catalog: {
            current: async () => snapshot,
            layerBySlug: async (slug: string) => snapshot.layersBySlug.get(slug),
          },
          tiles: createTileService(db, createLiveTileEngine(db)),
          tokens: api.tokens,
          baseUrl: `${TEST_APP_URL}/ogc`,
          pubBaseUrl: `${TEST_APP_URL}/pub`,
          bundledFonts: [],
        }),
      );
      const { token } = await api.tokens.issue({ sub: admin.id, teams: [], admin: true });
      const asked = async (layerId: string) => {
        const slug = snapshot.layersById.get(layerId)?.slug;
        const queries = vi.spyOn(pg.Client.prototype, "query");
        try {
          const res = await app.request(`/ogc/collections/${slug}/tiles/WebMercatorQuad/5/10/17`, {
            headers: { authorization: `Bearer ${token}` },
          });
          expect(res.status).toBe(200);
          return queries.mock.calls.map(([query]) =>
            typeof query === "string" ? query : (query as unknown as { text: string }).text,
          );
        } finally {
          queries.mockRestore();
        }
      };
      // The first request may open a connection.
      await asked(plain);
      const [other, own] = [await asked(plain), await asked(id)];
      expect(other.length).toBeGreaterThan(0);
      expect(own).toHaveLength(other.length);
      expect(own.join(" ")).not.toMatch(/recipe/);
    });

    it("loads it with the catalog, so a tile asks nothing more", async () => {
      const [id, plain] = [await made([await layer()]), await layer()];
      const catalog = await loadCatalog(db);
      const cached = [...catalog.layersById.values()];
      expect(cached.find((l) => l.id === id)?.hasRecipe).toBe(true);
      expect(cached.find((l) => l.id === plain)?.hasRecipe).toBe(false);
    });
  });
});
