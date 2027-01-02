/**
 * What a publisher may do with uploads and jobs (D-169), against a real
 * database, and the ways round it: someone else's upload, a layer they don't
 * manage, a team, a role or a right that went meanwhile.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { CurrentUser } from "../auth/guard.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { ApiError } from "../errors.js";
import { createExportService, type ExportService } from "../exports/service.js";
import { createJobService, type JobService } from "../jobs/service.js";
import { createPermissionService } from "../permissions/service.js";
import { type FakeQueue, type FakeStorage, fakeQueue, fakeStorage } from "../testing/fakes.js";
import { addPerson, addTeam, type TestTeam } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createUploadService, type UploadService } from "./service.js";

async function failure(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ApiError) return `${e.status} ${e.code}`;
    throw e;
  }
  return "no error";
}

const FILE = { filename: "a.geojson", size: 5, contentType: "" };
const NOWHERE = "00000000-0000-4000-8000-000000000000";

describe.skipIf(!adminUrl)("publishers' uploads and jobs (integration, D-169)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let queue: FakeQueue;
  let storage: FakeStorage;
  let jobs: JobService;
  let uploads: UploadService;
  let exports: ExportService;
  let town: TestTeam;
  let parks: TestTeam;
  let pat: CurrentUser;
  let olga: CurrentUser;
  let boss: CurrentUser;
  let eddy: CurrentUser;

  const sql = (text: string, values: unknown[] = []) => testDb.query("superuser", text, values);
  let count = 0;
  async function layer(uploadId: string | null = null, kind = "raster"): Promise<string> {
    const { rows } = await sql(
      `insert into karta.layers (slug, title, kind, source_type, visibility, mode, upload_id)
       values ($1, $1, $2::karta.layer_kind, 'upload', 'private', 'live', $3) returning id`,
      [`layer-${++count}`, kind, uploadId],
    );
    return rows[0].id;
  }
  async function allow(team: TestTeam, layerId: string, actions: string[], rule: unknown = null) {
    for (const action of actions) {
      await sql(
        `insert into karta.permissions (team_id, layer_id, action, row_filter)
         values ($1, $2, $3::karta.permission_action, $4)`,
        [team.id, layerId, action, rule === null ? null : JSON.stringify(rule)],
      );
    }
  }
  async function managed(uploadId: string | null = null, team = town): Promise<string> {
    const id = await layer(uploadId);
    await allow(team, id, ["read", "manage"]);
    return id;
  }
  /** Started, with its file in storage. */
  async function started(user: CurrentUser, teamId: string | null, file = FILE): Promise<string> {
    const { upload } = await uploads.create({ ...file, teamId }, user);
    const { rows } = await sql("select storage_key from karta.uploads where id = $1", [upload.id]);
    storage.objects.set(rows[0].storage_key, file.size);
    return upload.id;
  }
  async function finished(user: CurrentUser, teamId: string | null): Promise<string> {
    const id = await started(user, teamId);
    const { job } = await uploads.complete(id, undefined, user);
    await sql("update karta.jobs set status = 'succeeded' where id = $1", [job.id]);
    await sql("update karta.uploads set status = 'done' where id = $1", [id]);
    return id;
  }
  const complete = (id: string, user: CurrentUser, layerId?: string) =>
    uploads.complete(id, undefined, user, undefined, layerId ? { layerId } : undefined);
  const leave = (user: CurrentUser, team: TestTeam) =>
    sql("delete from karta.team_members where user_id = $1 and team_id = $2", [user.id, team.id]);
  const role = (user: CurrentUser, to: string) =>
    sql("update karta.users set role = $1::karta.user_role where id = $2", [to, user.id]);
  const payload = async (jobId: string) =>
    (await sql("select payload from karta.jobs where id = $1", [jobId])).rows[0].payload;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    db = createDb(testDb.urlFor("karta_app"), "5s");
    town = await addTeam(testDb, "Town");
    parks = await addTeam(testDb, "Parks");
    pat = await addPerson(testDb, "Pat", "publisher", [town]);
    olga = await addPerson(testDb, "Olga", "publisher", [town, parks]);
    boss = await addPerson(testDb, "Boss", "admin");
    eddy = await addPerson(testDb, "Eddy", "editor", [town]);
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });
  beforeEach(async () => {
    await sql("delete from karta.layers; delete from karta.jobs; delete from karta.uploads");
    for (const [user, team] of [
      [pat, town],
      [olga, town],
      [olga, parks],
      [eddy, town],
    ] as const) {
      await sql(
        "insert into karta.team_members (user_id, team_id) values ($1, $2) on conflict do nothing",
        [user.id, team.id],
      );
    }
    for (const user of [pat, olga]) await role(user, "publisher");
    await role(boss, "admin");
    queue = fakeQueue();
    storage = fakeStorage();
    jobs = createJobService(db, queue);
    uploads = createUploadService(db, storage, jobs, { maxBytes: 1e9 });
    exports = createExportService({
      db,
      jobs,
      storage,
      settings: { ttlHours: 1, maxFeatures: 1, signedUrlTtlSeconds: 60 },
    } as unknown as Parameters<typeof createExportService>[0]);
  });

  describe("starting and completing", () => {
    it("takes the team's id in upper case too", async () => {
      const { upload } = await uploads.create({ ...FILE, teamId: town.id.toUpperCase() }, pat);
      expect(upload.team).toEqual({ id: town.id, name: "Town" });
      expect(await failure(uploads.create({ ...FILE, teamId: parks.id.toUpperCase() }, pat))).toBe(
        "403 not_in_team",
      );
    });

    it("needs one of the publisher's own teams, and hands it to the worker", async () => {
      expect(await failure(uploads.create(FILE, pat))).toBe("422 team_required");
      expect(await failure(uploads.create({ ...FILE, teamId: null }, pat))).toBe(
        "422 team_required",
      );
      expect(await failure(uploads.create({ ...FILE, teamId: parks.id }, pat))).toBe(
        "403 not_in_team",
      );
      expect(await failure(uploads.create({ ...FILE, teamId: NOWHERE }, pat))).toBe(
        "403 not_in_team",
      );
      expect(await failure(uploads.create({ ...FILE, teamId: town.id }, eddy))).toBe(
        "403 ability_required",
      );
      const id = await started(pat, town.id);
      const { upload, job } = await complete(id, pat);
      expect(upload.team).toEqual({ id: town.id, name: "Town" });
      expect(await payload(job.id)).toEqual({
        job_id: job.id,
        upload_id: id,
        team_id: town.id,
      });
    });

    it("lets an admin choose any team, or none", async () => {
      expect(await failure(uploads.create({ ...FILE, teamId: NOWHERE }, boss))).toBe(
        "422 team_not_found",
      );
      const none = await complete(await started(boss, null), boss);
      expect(none.upload.team).toBeNull();
      expect(await payload(none.job.id)).not.toHaveProperty("team_id");
      const given = await complete(await started(boss, parks.id), boss);
      expect(await payload(given.job.id)).toMatchObject({ team_id: parks.id });
    });

    it("refuses to finish it once they left the team, or lost the role", async () => {
      const id = await started(pat, town.id);
      await leave(pat, town);
      expect(await failure(complete(id, pat))).toBe("403 not_in_team");
      expect(await failure(uploads.signParts(id, [1], pat))).toBe("403 not_in_team");
      await sql("insert into karta.team_members (user_id, team_id) values ($1, $2)", [
        pat.id,
        town.id,
      ]);
      await role(pat, "editor");
      expect(await failure(complete(id, pat))).toBe("403 ability_required");
      expect(queue.added).toEqual([]);
      // Giving it up is always theirs to do.
      expect((await uploads.abort(id, pat)).status).toBe("aborted");
    });

    it("checks the team again when the job is recorded, after storage answered", async () => {
      const id = await started(pat, town.id);
      const head = storage.head;
      storage.head = async (key) => {
        await leave(pat, town);
        return head(key);
      };
      expect(await failure(complete(id, pat))).toBe("403 not_in_team");
      expect((await uploads.get(id, boss)).upload.status).toBe("pending");
      expect(queue.added).toEqual([]);
    });

    it("lets only who started it finish it, or an admin; the team may give it up", async () => {
      const id = await started(pat, town.id);
      expect(await failure(complete(id, olga))).toBe("403 not_your_upload");
      expect(await failure(uploads.signParts(id, [1], olga))).toBe("403 not_your_upload");
      const theirs = await started(olga, parks.id);
      expect(await failure(complete(theirs, pat))).toBe("404 upload_not_found");
      expect(await failure(uploads.abort(theirs, pat))).toBe("404 upload_not_found");
      expect((await complete(id, boss)).upload.status).toBe("uploaded");
      const other = await started(pat, town.id);
      expect((await uploads.abort(other, olga)).status).toBe("aborted");
    });
  });

  describe("replacing a layer's data", () => {
    const tif = { ...FILE, filename: "a.tif" };

    it("needs manage on the layer, and tells nothing of one they can't read", async () => {
      const [hidden, readable, mine] = [await layer(), await layer(), await managed()];
      await allow(town, readable, ["read"]);
      const id = await started(pat, town.id, tif);
      expect(await failure(complete(id, pat, hidden))).toBe("422 layer_not_found");
      expect(await failure(complete(id, pat, NOWHERE))).toBe("422 layer_not_found");
      expect(await failure(complete(id, pat, readable))).toBe("403 manage_required");
      const { job } = await complete(id, pat, mine);
      // No team: a replace gives nobody anything.
      expect(await payload(job.id)).toEqual({ job_id: job.id, upload_id: id, layer_id: mine });
    });

    it("says so when the upload starts, before the file is sent", async () => {
      const [hidden, readable, mine] = [await layer(), await layer(), await managed()];
      await allow(town, readable, ["read"]);
      const start = (layerId: string) =>
        uploads.create({ ...tif, teamId: town.id, replace: { layerId } }, pat);
      const count = async () =>
        (await sql("select count(*)::int as n from karta.uploads")).rows[0].n;
      const before = await count();
      expect(await failure(start(hidden))).toBe("422 layer_not_found");
      expect(await failure(start(NOWHERE))).toBe("422 layer_not_found");
      expect(await failure(start(readable))).toBe("403 manage_required");
      // Refused before anything is recorded or asked of storage.
      expect(await count()).toBe(before);
      expect((await start(mine)).upload.status).toBe("pending");
    });

    it("checks the layer again when the job is recorded", async () => {
      const mine = await managed();
      const id = await started(pat, town.id, tif);
      const head = storage.head;
      storage.head = async (key) => {
        await sql("delete from karta.permissions where layer_id = $1 and action = 'manage'", [
          mine,
        ]);
        return head(key);
      };
      expect(await failure(complete(id, pat, mine))).toBe("403 manage_required");
      expect(queue.added).toEqual([]);
    });

    it("tells the worker to keep row rules, unless an admin replaces", async () => {
      const vector = await layer(null, "vector");
      await allow(town, vector, ["read", "manage"]);
      const replace = async (user: CurrentUser) => {
        const id = await started(user, user.isAdmin ? null : town.id);
        const { job } = await uploads.complete(id, undefined, user, undefined, {
          layerId: vector,
          allowDroppedColumns: true,
        });
        await sql("update karta.jobs set status = 'failed' where id = $1", [job.id]);
        return job.id;
      };
      expect(await payload(await replace(pat))).toMatchObject({
        allow_dropped_columns: true,
        keep_row_rules: true,
      });
      const byAdmin = await replace(boss);
      expect(await payload(byAdmin)).not.toHaveProperty("keep_row_rules");
      // Nor does the publisher get round it by retrying the admin's job.
      // A coordinate system chosen with it (D-281) changes nothing of that.
      expect((await jobs.retry(byAdmin, pat, { sourceSrid: 32748 })).status).toBe("queued");
      expect(await payload(byAdmin)).toMatchObject({
        allow_dropped_columns: true,
        keep_row_rules: true,
        source_srid: 32748,
      });
    });
  });

  describe("seeing and deleting files", () => {
    it("lists and opens their teams' uploads only", async () => {
      const mine = await finished(pat, town.id);
      const colleague = await finished(olga, town.id);
      const foreign = await finished(olga, parks.id);
      const admins = await finished(boss, null);
      const listed = async (user: CurrentUser) =>
        (await uploads.list({}, user)).uploads.map((u) => u.id).sort();
      expect(await listed(pat)).toEqual([mine, colleague].sort());
      expect((await uploads.list({}, pat)).total).toBe(2);
      expect(await listed(boss)).toEqual([mine, colleague, foreign, admins].sort());
      for (const id of [foreign, admins]) {
        expect(await failure(uploads.get(id, pat))).toBe("404 upload_not_found");
        expect(await failure(uploads.delete(id, pat))).toBe("404 upload_not_found");
      }
      await leave(pat, town);
      expect(await listed(pat)).toEqual([]);
      expect(await failure(uploads.get(mine, pat))).toBe("404 upload_not_found");
    });

    it("shows the layers and jobs of a file that they may see, and no others", async () => {
      const id = await finished(olga, town.id);
      const [seen, hidden] = [await managed(id), await layer(id)];
      const detail = await uploads.get(id, pat);
      expect(detail.layers.map((l) => l.id)).toEqual([seen]);
      expect(detail.jobs).toEqual([]);
      expect((await uploads.get(id, olga)).jobs).toHaveLength(1);
      expect((await uploads.get(id, boss)).layers.map((l) => l.id).sort()).toEqual(
        [seen, hidden].sort(),
      );
    });

    it("deletes a team's file once unused, without naming layers they can't read", async () => {
      const id = await finished(olga, town.id);
      const hidden = await layer(id);
      // Another layer being public must not make this one readable.
      await sql("update karta.layers set visibility = 'public' where id = $1", [await layer()]);
      const error = await uploads.delete(id, pat).then(
        () => undefined,
        (e: ApiError) => e,
      );
      expect(error).toMatchObject({ status: 409, code: "upload_in_use", details: { layers: [] } });
      await sql("delete from karta.layers where id = $1", [hidden]);
      await uploads.delete(id, pat);
      expect(storage.objects.size).toBe(0);
    });

    it("keeps another team's file when its layer is deleted", async () => {
      const id = await finished(olga, parks.id);
      const mine = await managed(id);
      expect(await failure(uploads.checkUnused(id, mine, pat))).toBe("403 not_in_team");
      expect((await uploads.checkUnused(id, mine, olga)).id).toBe(id);
      expect(await uploads.tryDelete(id, pat)).toBe(false);
    });

    it("gives the original file only to who manages every layer of it, in its team", async () => {
      const id = await finished(olga, town.id);
      const mine = await managed(id);
      await expect(exports.originalUploadUrl(pat, mine)).resolves.toContain("");
      // What the layer's `canDownloadOriginal` says.
      const offered = async (user: CurrentUser, layerId: string) =>
        (await createPermissionService(db).downloadableOriginals(user, [layerId])).has(layerId);
      expect(await offered(pat, mine)).toBe(true);
      const second = await layer(id);
      expect(await failure(exports.originalUploadUrl(pat, mine))).toBe("403 manage_required");
      expect([await offered(pat, mine), await offered(boss, mine)]).toEqual([false, true]);
      await expect(exports.originalUploadUrl(boss, mine)).resolves.toContain("");
      await sql("delete from karta.layers where id = $1", [second]);
      const foreign = await managed(await finished(olga, parks.id));
      expect(await failure(exports.originalUploadUrl(pat, foreign))).toBe("403 manage_required");
      expect(await offered(pat, foreign)).toBe(false);
    });

    it("gives the file from the upload too, and says what may be done with it (D-198)", async () => {
      const id = await finished(olga, town.id);
      const shown = async (user: CurrentUser) => {
        const [listed] = (await uploads.list({}, user)).uploads.filter((u) => u.id === id);
        const { upload } = await uploads.get(id, user);
        expect(listed).toEqual(upload);
        return [upload.canDownload, upload.inUse];
      };
      await sql("update karta.jobs set status = 'running' where upload_id = $1", [id]);
      expect(await shown(pat)).toEqual([true, "job"]);
      await sql("update karta.jobs set status = 'succeeded' where upload_id = $1", [id]);
      expect(await shown(pat)).toEqual([true, null]);
      // One that only drops a table never reads the file.
      await sql(
        "update karta.jobs set status = 'queued', type = 'drop_uploaded_table' where upload_id = $1",
        [id],
      );
      expect(await shown(pat)).toEqual([true, null]);
      await expect(exports.uploadUrl(pat, id)).resolves.toContain("");

      const other = await layer(id);
      expect(await shown(pat)).toEqual([false, "layer"]);
      expect(await shown(boss)).toEqual([true, "layer"]);
      expect(await failure(exports.uploadUrl(pat, id))).toBe("403 manage_required");
      await expect(exports.uploadUrl(boss, id)).resolves.toContain("");
      await sql("delete from karta.layers where id = $1", [other]);

      const foreign = await finished(olga, parks.id);
      expect(await failure(exports.uploadUrl(pat, foreign))).toBe("404 upload_not_found");
      expect(await failure(exports.uploadUrl(pat, "nope"))).toBe("404 upload_not_found");
      await sql("update karta.uploads set status = 'aborted' where id = $1", [id]);
      expect(await shown(boss)).toEqual([false, null]);
      expect(await failure(exports.uploadUrl(boss, id))).toBe("404 original_file_not_found");
      await sql("update karta.uploads set for_attachments = true where id = $1", [id]);
      expect(await failure(exports.uploadUrl(boss, id))).toBe("404 upload_not_found");
    });
  });

  describe("jobs", () => {
    const failed = async (
      by: CurrentUser | null,
      layerId: string | null,
      type = "raster_build",
    ) => {
      const id = randomUUID();
      await sql(
        `insert into karta.jobs (id, type, status, payload, layer_id, created_by, result)
         values ($1::uuid, $2, 'failed', jsonb_build_object('job_id', $1::text), $3, $4, $5)`,
        [
          id,
          type,
          layerId,
          by?.id ?? null,
          JSON.stringify({ removed_permissions: [{ team: "Parks" }], rows: 3 }),
        ],
      );
      return id;
    };

    it("are theirs and those of layers they manage: seen, retried and cancelled", async () => {
      const [mine, foreign] = [await managed(), await layer()];
      const own = await complete(await started(pat, town.id), pat);
      const ofLayer = await failed(boss, mine);
      const others = [await failed(boss, foreign), await failed(olga, null)];
      const listed = (await jobs.list({}, pat)).jobs.map((j) => j.id).sort();
      expect(listed).toEqual([own.job.id, ofLayer].sort());
      expect((await jobs.list({}, pat)).total).toBe(2);
      for (const id of others) {
        expect(await failure(jobs.get(id, pat))).toBe("404 job_not_found");
        expect(await failure(jobs.retry(id, pat))).toBe("404 job_not_found");
        expect(await failure(jobs.cancel(id, pat))).toBe("404 job_not_found");
      }
      expect((await jobs.retry(ofLayer, pat)).status).toBe("queued");
      expect((await jobs.cancel(ofLayer, pat)).status).toBe("cancelled");
      expect((await jobs.cancel(own.job.id, pat)).status).toBe("cancelled");
    });

    it("can't be retried once they may no longer do the same, their own included", async () => {
      const mine = await managed();
      const replace = await failed(pat, mine);
      const fresh = await complete(await started(pat, town.id), pat);
      await jobs.cancel(fresh.job.id, pat);
      await leave(pat, town);
      expect(await failure(jobs.retry(replace, pat))).toBe("404 layer_not_found");
      expect(await failure(jobs.retry(fresh.job.id, pat))).toBe("403 not_in_team");
      expect(queue.added).toHaveLength(1);
      expect((await jobs.retry(fresh.job.id, boss)).status).toBe("queued");
    });

    it("of an admin who no longer is one are judged by the database, not the session", async () => {
      const id = await failed(null, await layer());
      await role(boss, "editor");
      expect(await failure(jobs.retry(id, boss))).toBe("404 layer_not_found");
      expect(await failure(uploads.create({ ...FILE, teamId: null }, boss))).toBe(
        "403 ability_required",
      );
    });

    it("don't tell a publisher which teams lost a permission to a replace", async () => {
      const { jobToJson } = await import("../jobs/service.js");
      const id = await failed(boss, await managed());
      const row = await jobs.get(id, pat);
      expect(jobToJson(row, pat).result).toEqual({ rows: 3 });
      expect(jobToJson(row).result).toEqual({ rows: 3 });
      expect(jobToJson(row, boss).result).toHaveProperty("removed_permissions");
    });
  });

  it("does not deadlock with a team being deleted", async () => {
    for (let i = 0; i < 10; i++) {
      const team = await addTeam(testDb, `Gone ${i}`);
      await sql("insert into karta.team_members (user_id, team_id) values ($1, $2)", [
        pat.id,
        team.id,
      ]);
      const id = await started(pat, team.id);
      const [answer] = await Promise.all([
        failure(complete(id, pat)),
        sql("delete from karta.teams where id = $1", [team.id]),
      ]);
      // Either it was completed first, or the upload has no team they are in.
      expect(["no error", "403 not_in_team", "404 upload_not_found"]).toContain(answer);
    }
  });
});
