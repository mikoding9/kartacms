/**
 * Rasters and custom tools as sources and steps of recipes (D-260, D-261) over PostgreSQL:
 * who may use which layer, what the server says of it, and when a recipe stops. The rest of
 * recipes is in recipes.integration.test.ts. The worker's part is played with SQL.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CurrentUser } from "../auth/guard.js";
import { createDb, type Db } from "../db/client.js";
import { transact } from "../db/retry.js";
import { WEBHOOK_EVENTS } from "../db/schema.js";
import { setupDatabase } from "../db/setup.js";
import { apiCaller } from "../mcp/call.js";
import { TOOLS } from "../mcp/tools.js";
import { addUploadLayer, givePermission, TEST_APP_URL, testApi } from "../testing/api.js";
import { addPerson, addTeam, type TestTeam } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { recipeOf, recordRun } from "./run.js";

const { tools: MANIFESTS } = JSON.parse(
  readFileSync(
    new URL(
      "../../../../../packages/schemas/recipes/fixtures/raster_and_tools.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
/** Takes any shapes and, if given, a layer of parks with a field of times. */
const PARTS = {
  ...MANIFESTS.parts,
  params: {
    ...MANIFESTS.parts.params,
    properties: { which: { type: "string", "x-karta-field": { input: "parks" } } },
  },
};
const HEIGHTS = { settings: { kind: "data", elevation: true } };
const CONTOURS = { tool: "contours", interval: 10, as: "lines" };
const RULE = { attr: "region", op: "eq", value: "West" };

describe.skipIf(!adminUrl)("rasters and custom tools in recipes (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let api: ReturnType<typeof testApi>;
  let planners: TestTeam;
  let others: TestTeam;
  let admin: CurrentUser;
  let mia: CurrentUser;
  let otto: CurrentUser;
  let ed: CurrentUser;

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
    otto = await addPerson(testDb, "Otto", "publisher", [others]);
    ed = await addPerson(testDb, "Ed", "editor", [planners]);
    db = createDb(testDb.urlFor("karta_app"), "10s");
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });
  beforeEach(async () => {
    api = testApi(db);
    await sql("delete from karta.tools");
    await tool("parts", PARTS);
  });

  /** As the worker writes it. */
  const tool = (name: string, manifest: unknown, state = "ok", hash = "hash-1") =>
    testDb.query(
      "karta_worker",
      `insert into karta.tools (name, manifest, manifest_hash, state, message, seen_at)
       values ($1, $2, $3, $4, $5, now())
       on conflict (name) do update set manifest = $2, manifest_hash = $3, state = $4`,
      [name, manifest === null ? null : JSON.stringify(manifest), hash, state, null],
    );

  async function ask<T = Record<string, unknown>>(
    user: CurrentUser,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; text: string; json: T & { error?: string } }> {
    const res = await api.app.request(`/api${path}`, {
      method,
      headers: {
        "x-test-user": user.id,
        origin: TEST_APP_URL,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, text, json: text ? JSON.parse(text) : undefined };
  }

  type Actions = Parameters<typeof givePermission>[3];
  const ALL: Actions = ["read", "export", "write", "manage"];

  async function layer(actions: Actions = ALL, team = planners): Promise<string> {
    const { id } = await addUploadLayer(testDb);
    if (actions.length > 0) await givePermission(testDb, team.id, id, actions);
    return id;
  }

  async function rasterLayer(
    raster: unknown = HEIGHTS,
    actions: Actions = ["read", "export"],
  ): Promise<{ id: string; uploadId: string }> {
    const uploadId = randomUUID();
    await sql(
      `insert into karta.uploads (id, storage_key, filename, size, content_type, status, team_id)
       values ($1::uuid, 'uploads/' || $1::text || '/dem.tif', 'dem.tif', 10, 'image/tiff', 'done', $2)`,
      [uploadId, planners.id],
    );
    const [{ id }] = await sql(
      `insert into karta.layers (slug, kind, source_type, upload_id, title, raster)
       values ('r-' || gen_random_uuid(), 'raster', 'upload', $1, 'Heights', $2) returning id`,
      [uploadId, JSON.stringify(raster)],
    );
    if (actions.length > 0) await givePermission(testDb, planners.id, id, actions);
    return { id, uploadId };
  }

  const from = (source: string, ...steps: unknown[]) => ({ version: 1, source, steps });
  const parts = (inputs: Record<string, string> = {}, params: Record<string, unknown> = {}) => ({
    tool: "custom",
    name: "parts",
    inputs,
    params,
  });

  interface Checked {
    steps: { kind: string; geometryFamily: string | null; fields: { name: string }[] }[];
    problems: { step: number | null; path: string; message: string }[];
    sources: { id: string }[];
  }
  const check = (user: CurrentUser, recipe: unknown) =>
    ask<Checked>(user, "POST", "/recipes/check", { recipe });

  /** A made layer, as the worker writes it. */
  async function made(recipe: { source: string; steps: unknown[] }, values = {}): Promise<string> {
    const id = await layer();
    const all = {
      layer_id: id,
      recipe: JSON.stringify(recipe),
      owner_id: mia.id,
      made_at: new Date(Date.now() - 3_600_000),
      ...values,
    };
    const names = Object.keys(all);
    await testDb.query(
      "karta_worker",
      `insert into karta.recipes (${names.join(", ")}) values (${names.map((_, i) => `$${i + 1}`).join(", ")})`,
      Object.values(all),
    );
    await sql(
      `insert into karta.recipe_sources (layer_id, source_layer_id, title)
       select $1, id, title from karta.layers where position(id::text in $2) > 0`,
      [id, JSON.stringify(recipe)],
    );
    return id;
  }

  const lastRun = (inputs: Record<string, string | null>, hash = "hash-1") =>
    JSON.stringify({
      tools: [
        {
          step: 1,
          name: "parts",
          version: "2",
          image: "example.org/parts",
          manifest_hash: hash,
          params: { which: "region" },
          inputs,
          used: { cell_m: 4711 },
          notes: ["West was left out."],
        },
      ],
    });

  /** What the schedule's runner gets when it is time to make the layer again. */
  const run = (id: string) =>
    transact(db, async (tx) => {
      const row = await recipeOf(tx, id);
      if (!row) throw new Error("There is no recipe.");
      return recordRun(tx, api.jobs, {}, id, row);
    });

  describe("a raster as a source", () => {
    it("is read from an upload with values", async () => {
      const { id } = await rasterLayer();
      const { json } = await check(mia, from(id, { tool: "slope", unit: "degree" }, CONTOURS));
      expect(json.problems).toEqual([]);
      expect(json.steps.map((s) => [s.kind, s.geometryFamily])).toEqual([
        ["raster", null],
        ["raster", null],
        ["vector", "line"],
      ]);
      expect(json.sources.map((s) => s.id)).toEqual([id]);
      const made = await ask<{ job: { id: string } }>(mia, "POST", "/recipes", {
        title: "Lines",
        teamId: planners.id,
        recipe: from(id, CONTOURS),
      });
      expect(made.status).toBe(202);
      const [job] = await sql("select payload from karta.jobs where id = $1", [made.json.job.id]);
      expect(job.payload.recipe).toEqual(from(id, CONTOURS));
    });

    it("is refused for a picture, for classes, and without its file", async () => {
      const why = async (id: string, user = mia) =>
        (await check(user, from(id, CONTOURS))).json.problems[0]?.message;
      expect(await why((await rasterLayer({ settings: { kind: "imagery" } })).id)).toMatch(
        /a picture/,
      );
      const classes = await rasterLayer({ settings: { kind: "data", categorical: true } });
      expect(await why(classes.id)).toMatch(/classes/);
      for (const change of ["upload_id = null", "source_type = 'remote'"]) {
        const { id } = await rasterLayer();
        await sql(`update karta.layers set ${change} where id = $1`, [id]);
        // For an admin too.
        expect(await why(id, admin), change).toMatch(/file is gone|uploaded rasters/);
      }
    });

    it("needs the right to export it, and tells nothing of one that can't be opened", async () => {
      const [readOnly, secret] = [
        (await rasterLayer(HEIGHTS, ["read"])).id,
        (await rasterLayer(HEIGHTS, [])).id,
      ];
      const areas = await layer();
      const uses = (id: string) => [
        from(id, CONTOURS),
        from(
          areas,
          { tool: "buffer", distance: 5 },
          { tool: "zonal", layer: id, measure: "value", stats: [{ op: "mean", as: "height" }] },
        ),
        from(areas, parts({ parks: id })),
      ];
      for (const recipe of uses(readOnly)) {
        const { json } = await check(mia, recipe);
        expect(json.problems.map((p) => p.message)).toEqual([
          expect.stringMatching(/may export it/),
        ]);
      }
      const missing = randomUUID();
      const answers = async (id: string) =>
        (await Promise.all(uses(id).map((recipe) => check(mia, recipe))))
          .map((answer) => answer.text)
          .join()
          .replaceAll(id, "ID");
      const told = await answers(secret);
      expect(told).toBe(await answers(missing));
      expect(told).not.toContain("raster layer");
    });

    it("keeps its file while the layer is there", async () => {
      const { id, uploadId } = await rasterLayer();
      await made(from(id, CONTOURS));
      const { status, json } = await ask(admin, "DELETE", `/uploads/${uploadId}`);
      expect([status, json.error]).toEqual([409, "upload_in_use"]);
    });

    it("stops the recipe when it becomes a picture", async () => {
      const { id } = await rasterLayer();
      const over = await made(from(id, CONTOURS));
      expect(await run(over)).toMatchObject({ job: { type: "recipe_run" } });
      await sql("delete from karta.jobs where layer_id = $1", [over]);
      await sql(
        `update karta.layers set raster = '{"settings": {"kind": "imagery"}}' where id = $1`,
        [id],
      );
      expect(await run(over)).toEqual({ stop: "no_access" });
    });
  });

  describe("custom tools", () => {
    it("are listed for those who make layers, without an address", async () => {
      await tool("land", null, "unreachable");
      await tool("odd", { contract: 2, title: "Odd" });
      const { status, json } = await ask<{ tools: Record<string, unknown>[] }>(
        mia,
        "GET",
        "/tools",
      );
      expect(status).toBe(200);
      expect(json.tools).toMatchObject([
        { name: "land", title: "land", version: null, state: "unreachable", manifest: null },
        { name: "odd", title: "odd", state: "invalid", manifest: null },
        { name: "parts", title: "Parts of parks", version: "2", state: "ok", manifest: PARTS },
      ]);
      expect((await ask(ed, "GET", "/tools")).json.error).toBe("ability_required");
    });

    it("are checked against what they say they need", async () => {
      const [source, parks] = [await layer(), await layer()];
      const good = await check(mia, from(source, parts({ parks }, { which: "region" })));
      expect(good.json.problems).toEqual([]);
      expect(good.json.steps[1]?.fields.map((f) => f.name)).toContain("note");
      expect(good.json.sources).toHaveLength(2);
      const bad = await check(mia, from(source, parts({ parks }, { which: "height", x: 1 })));
      expect(bad.json.problems.map((p) => p.path)).toEqual(["params.x", "params.which"]);
      await sql("delete from karta.tools");
      const gone = await check(mia, from(source, parts({ parks })));
      expect(gone.json.problems).toMatchObject([{ step: 1, path: "name" }]);
    });

    it("tell nothing of a layer one can't open, nor of its fields", async () => {
      const [source, secret] = [await layer(ALL, others), await layer()];
      const answer = async (id: string, which: string) =>
        (await check(otto, from(source, parts({ parks: id }, { which })))).text.replaceAll(
          id,
          "ID",
        );
      const told = await answer(secret, "region");
      expect(told).toBe(await answer(secret, "no_such_field"));
      expect(told).toBe(await answer(randomUUID(), "region"));
      const { status, json } = await ask(otto, "POST", "/recipes", {
        title: "x",
        teamId: others.id,
        recipe: from(source, parts({ parks: secret })),
      });
      expect([status, json.error]).toEqual([422, "invalid_recipe"]);
      // A layer in a place that no step has isn't read, so nothing is said of it.
      const smuggled = { ...parts(), layer: secret };
      const extra = await check(otto, from(source, smuggled));
      expect(extra.json.problems).toMatchObject([{ path: "layer" }]);
      expect(extra.json.sources.map((s) => s.id)).toEqual([source]);
    });

    it("count their layers as sources: a circle, a row rule, a deleted one", async () => {
      const [source, parks] = [await layer(), await layer()];
      const id = await made(from(source, parts({ parks })));
      const circle = await ask(mia, "PUT", `/layers/${id}/recipe`, {
        recipe: from(source, parts({ parks: id })),
      });
      expect(circle.text).toMatch(/made from itself/);
      const rule = await ask<{ madeLayers: { id: string }[] }>(
        admin,
        "PUT",
        `/layers/${parks}/permissions/${others.id}`,
        { rowFilter: RULE },
      );
      expect(rule.json.madeLayers.map((l) => l.id)).toEqual([id]);
      const [row] = await sql("select stopped from karta.recipes where layer_id = $1", [id]);
      expect(row.stopped).toBe("row_rule");

      const second = await made(from(source, parts({ parks: await layer() })));
      const [{ source_layer_id: gone }] = await sql(
        "select source_layer_id from karta.recipe_sources where layer_id = $1 and source_layer_id <> $2",
        [second, source],
      );
      expect((await ask(admin, "DELETE", `/layers/${gone}`)).status).toBeLessThan(300);
      expect(
        (await sql("select stopped from karta.recipes where layer_id = $1", [second]))[0].stopped,
      ).toBe("source_gone");
    });

    interface View {
      usedTools: {
        params: object;
        inputs: Record<string, string | null>;
        used: object;
        notes: string[];
      }[];
      sources: { id: string; readable: boolean }[];
      lastRun: unknown;
    }

    it("say what they used to those who can open all layers", async () => {
      const [source, secret] = [await layer(), await layer([])];
      const step = parts({ parks: secret }, { which: "region" });
      const id = await made(from(source, step), { last_run: lastRun({ parks: secret }) });
      const whole = await ask<View>(admin, "GET", `/layers/${id}/recipe`);
      expect(whole.json.usedTools).toEqual([
        {
          step: 1,
          name: "parts",
          version: "2",
          image: "example.org/parts",
          manifestHash: "hash-1",
          params: { which: "region" },
          inputs: { parks: secret },
          used: { cell_m: 4711 },
          notes: ["West was left out."],
        },
      ]);
      const { json, text } = await ask<View>(mia, "GET", `/layers/${id}/recipe`);
      for (const word of [secret, "region", "4711", "West"]) expect(text).not.toContain(word);
      expect(json.usedTools[0]?.inputs.parks).toBe(json.sources[1]?.id);
      expect(json.lastRun).toBeNull();
    });

    it("say nothing to those who may see a source only in part, or that is gone", async () => {
      const [source, other] = [await layer(), await layer()];
      const id = await made(from(source, parts({ parks: other })), {
        last_run: lastRun({ parks: other }),
        step_counts: "[815, 3]",
      });
      const [job] = await sql(
        `insert into karta.jobs (type, status, layer_id, payload, result, finished_at)
         values ('recipe_run', 'succeeded', $1, $2, $3, now()) returning id`,
        [
          id,
          JSON.stringify({ recipe: from(source, parts({ parks: other })), owner_id: mia.id }),
          JSON.stringify({ step_counts: [815, 3], small_areas: 2, repaired: 5, bytes: 9 }),
        ],
      );
      const seen = async (user = mia) => {
        const { json } = await ask<View & { stepCounts: number[] }>(
          user,
          "GET",
          `/layers/${id}/recipe`,
        );
        const [tool] = json.usedTools;
        const one = await ask<{ job: { result: object } }>(user, "GET", `/jobs/${job.id}`);
        return {
          tool: [tool?.params, tool?.used, tool?.notes],
          counts: json.stepCounts,
          result: one.json.job.result,
        };
      };
      const all = {
        tool: [{ which: "region" }, { cell_m: 4711 }, ["West was left out."]],
        counts: [815, 3],
        result: { step_counts: [815, 3], small_areas: 2, repaired: 5, bytes: 9 },
      };
      const silent = [{}, {}, []];
      const rule = (layerId: string, filter: string | null) =>
        sql(
          "update karta.permissions set row_filter = $2 where layer_id = $1 and action = 'read'",
          [layerId, filter],
        );
      const RULE = '{"col":"name","op":"eq","value":"x"}';
      expect(await seen()).toEqual(all);

      await rule(other, RULE);
      expect(await seen()).toEqual({
        tool: silent,
        counts: [815, 3],
        result: { step_counts: [815, 3], small_areas: 2, bytes: 9 },
      });
      expect(await seen(admin)).toEqual(all);
      await rule(other, null);

      await rule(source, RULE);
      expect(await seen()).toEqual({ tool: silent, counts: [], result: { bytes: 9 } });
      expect(await seen(admin)).toEqual(all);
      await rule(source, null);

      await sql("delete from karta.layers where id = $1", [other]);
      expect((await seen()).tool).toEqual(silent);
      expect(await seen(admin)).toEqual(all);
    });

    it("say nothing any more once the recipe is another one", async () => {
      const [source, secret] = [await layer(), await layer([])];
      const id = await made(from(source, parts({ parks: secret })), {
        last_run: lastRun({ parks: secret }),
        recipe: JSON.stringify(from(source, parts({ parks: secret }))),
      });
      await sql("update karta.layers set geometry_type = 'LineString' where id = $1", [id]);
      const { status, json, text } = await ask<View>(mia, "PUT", `/layers/${id}/recipe`, {
        recipe: from(source, parts()),
        run: false,
      });
      expect(status).toBe(200);
      expect(json.usedTools).toEqual([]);
      expect(text).not.toContain(secret);
    });

    it("stop a recipe when they are gone, or changed so that it no longer fits", async () => {
      const source = await layer();
      const id = await made(from(source, parts({}, {})), { last_run: lastRun({ parks: null }) });
      const again = async () => {
        await sql("delete from karta.jobs where layer_id = $1", [id]);
        return run(id);
      };
      expect(await again()).toHaveProperty("job");
      // One that doesn't answer may be back when the run asks.
      await tool("parts", PARTS, "unreachable");
      expect(await again()).toHaveProperty("job");
      // A new version that still fits.
      await tool("parts", { ...PARTS, version: "3" }, "ok", "hash-2");
      expect(await again()).toHaveProperty("job");
      const needs = { ...PARTS, params: { ...PARTS.params, required: ["which"] } };
      needs.inputs = PARTS.inputs.map((input: object) => ({ ...input, required: true }));
      await tool("parts", needs, "ok", "hash-3");
      expect(await again()).toEqual({ stop: "tool_changed" });
      // What it says is wrong for now: this run fails, and the next one asks again.
      await tool("parts", PARTS, "invalid", "hash-3");
      await expect(again()).rejects.toThrow(/tool of step 1/);
      await sql("delete from karta.tools");
      expect(await again()).toEqual({ stop: "tool_gone" });
    });
  });

  describe("what a tool says when it fails", () => {
    const WORDS = "Region Hidden-4711 has no land.";
    const FAILED = 'The tool "Parts" failed.';
    const ERROR = `${FAILED} It says: ${WORDS}`;

    /** A run that failed, of a made layer with its schedule. */
    async function failed(recipe: ReturnType<typeof from>, type = "recipe_run", values = {}) {
      const id = await made(recipe, values);
      const [job] = await sql(
        `insert into karta.jobs (type, status, layer_id, created_by, payload, error, finished_at)
         values ($1, 'failed', $2, $3, $4, $5, now()) returning id`,
        [type, id, mia.id, JSON.stringify({ recipe, layer_id: id, owner_id: mia.id }), ERROR],
      );
      await sql(
        `insert into karta.layer_schedules
           (layer_id, set_by, job_id, last_run_at, last_ended_at, last_status, last_error, failures)
         values ($1, $2, $3, now(), now(), 'failed', $4, 1)`,
        [id, mia.id, job.id, ERROR],
      );
      return { id, jobId: job.id as string };
    }

    /** The error on every way out, for this person. */
    async function errors(user: CurrentUser, { id, jobId }: { id: string; jobId: string }) {
      // biome-ignore lint/suspicious/noExplicitAny: the answers are read field by field
      const read = async (path: string) => (await ask<any>(user, "GET", path)).json;
      const { secret } = await api.apiKeys.createPersonalKey(
        { name: "Agent", access: "read", expiresAt: new Date(Date.now() + 86_400_000) },
        user.id,
      );
      const tool = TOOLS.find(({ name }) => name === "make_layer");
      const mcp = (await tool?.run({ jobId, checkOnly: false }, {
        call: apiCaller(api.app, `Bearer ${secret}`, {}),
      } as never)) as { error: string };
      const { jobs } = await read("/jobs?limit=200");
      const { failures } = await read("/schedules/failures");
      return {
        job: (await read(`/jobs/${jobId}`)).job.error,
        jobs: jobs.find((job: { id: string }) => job.id === jobId)?.error,
        schedule: (await read(`/layers/${id}/schedule`)).schedule.lastError,
        failures: failures.find((f: { layer: { id: string } }) => f.layer.id === id)?.error,
        recipe: (await read(`/layers/${id}/recipe`)).lastRun.error,
        mcp: mcp.error,
      };
    }
    const everywhere = (error: string) => ({
      job: error,
      jobs: error,
      schedule: error,
      failures: error,
      recipe: error,
      mcp: error,
    });

    it("reaches those who can open every layer it read, and nobody else", async () => {
      const [source, open, secret] = [await layer(), await layer(), await layer([])];
      expect(await errors(mia, await failed(from(source, parts({ parks: open }))))).toEqual(
        everywhere(ERROR),
      );
      const hiding = [
        from(source, parts({ parks: secret })),
        from(secret, parts({ parks: open })),
        from(source, { tool: "clip", layer: secret }, parts()),
      ];
      for (const recipe of hiding) {
        const run = await failed(recipe);
        // Also whose rights it used, and who started it.
        expect(await errors(mia, run)).toEqual(everywhere(FAILED));
        expect(await errors(admin, run)).toEqual(everywhere(ERROR));
      }
    });

    it("goes by the layers of that run, also when the recipe is another one or they are gone", async () => {
      const [source, secret, gone] = [await layer(), await layer([]), await layer()];
      const changed = await failed(from(source, parts({ parks: secret })));
      await sql("update karta.recipes set recipe = $2 where layer_id = $1", [
        changed.id,
        JSON.stringify(from(source)),
      ]);
      expect(await errors(mia, changed)).toEqual(everywhere(FAILED));

      const lost = await failed(from(source, parts({ parks: gone })));
      expect(await errors(mia, lost)).toEqual(everywhere(ERROR));
      await sql("delete from karta.layers where id = $1", [gone]);
      expect(await errors(mia, lost)).toEqual(everywhere(FAILED));

      const ruled = await layer();
      const partly = await failed(from(source, parts({ parks: ruled })));
      expect(await errors(mia, partly)).toEqual(everywhere(ERROR));
      await sql(
        `update karta.permissions set row_filter = '{"col":"name","op":"eq","value":"x"}'
         where layer_id = $1 and action = 'read'`,
        [ruled],
      );
      expect(await errors(mia, partly)).toEqual(everywhere(FAILED));

      // Without its job the schedule can't tell what it read.
      const jobless = await failed(from(source, parts()));
      await sql("update karta.layer_schedules set job_id = null where layer_id = $1", [jobless.id]);
      expect(await errors(mia, jobless)).toEqual({
        ...everywhere(ERROR),
        schedule: FAILED,
        failures: FAILED,
        recipe: FAILED,
      });
    });

    it("can't be found by searching either", async () => {
      const [source, secret] = [await layer(), await layer([])];
      const { jobId } = await failed(from(source, parts({ parks: secret })));
      const found = async (user: CurrentUser, q: string) => {
        const { json } = await ask<{ jobs: { id: string }[] }>(
          user,
          "GET",
          `/jobs?limit=200&q=${encodeURIComponent(q)}`,
        );
        return json.jobs.some((job) => job.id === jobId);
      };
      expect(await found(mia, "Hidden-4711")).toBe(false);
      expect(await found(mia, "Parts")).toBe(true);
      expect(await found(admin, "Hidden-4711")).toBe(true);
    });

    it("isn't in the changes that streams and webhooks are told of", async () => {
      const listener = new pg.Client({ connectionString: testDb.urlFor("superuser") });
      await listener.connect();
      const heard: string[] = [];
      listener.on("notification", ({ payload = "" }) => heard.push(payload));
      await listener.query("listen karta_jobs");
      await sql(
        `insert into karta.webhooks (name, url, secret_ciphertext, events)
         values ('Hook', 'https://hooks.example/', '', $1)`,
        [WEBHOOK_EVENTS],
      );
      const { jobId } = await failed(from(await layer(), parts()));
      await sql("update karta.jobs set status = 'running' where id = $1", [jobId]);
      await sql("update karta.jobs set status = 'failed' where id = $1", [jobId]);
      await vi.waitFor(() => expect(heard.join()).toContain(jobId));
      await listener.end();
      expect(heard.join()).not.toContain("It says");
      const told = JSON.stringify(await sql("select payload from karta.webhook_deliveries"));
      await sql("delete from karta.webhooks");
      expect(told).toContain(jobId);
      expect(told).not.toContain("It says");
    });

    it("leaves the errors of other work alone", async () => {
      const other = await failed(from(await layer([]), parts()), "vector_tile_build");
      expect(await errors(mia, other)).toEqual(everywhere(ERROR));
    });
  });
});
