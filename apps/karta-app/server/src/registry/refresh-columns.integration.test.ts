/**
 * Refresh captures a registered table's columns again (D-132): a column the
 * owner adds later reaches the layer; what depends on a dropped one is refused,
 * then removed only when the admin allows it (fail closed).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { ApiError } from "../errors.js";
import { createJobService } from "../jobs/service.js";
import { createTeamService, type TeamService } from "../teams/service.js";
import { fakeQueue } from "../testing/fakes.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { fieldViews, popupTitleOf } from "./fields.js";
import { createLayerRegistry, type LayerRegistry } from "./layers.js";

const USER_TABLES = `
  create schema town;
  create table town.trees (
    id integer primary key,
    species text,
    height numeric,
    planted date,
    geom geometry(Point, 4326) not null
  );
  insert into town.trees values
    (1, 'oak', 12, '2001-04-01', ST_SetSRID(ST_MakePoint(10, 50), 4326)),
    (2, 'ash', 8, '2010-05-01', ST_SetSRID(ST_MakePoint(10.1, 50.1), 4326));
  create table town.paths (id integer primary key, name text, geom geometry(Geometry, 4326) not null);
  insert into town.paths values (1, 'a', ST_SetSRID(ST_MakePoint(10, 50), 4326));
  grant usage on schema town to karta_app;
  grant select on town.trees, town.paths to karta_app;
`;

describe.skipIf(!adminUrl)("refresh captures the columns again (integration)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let registry: LayerRegistry;
  let teams: TeamService;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    await testDb.query("superuser", USER_TABLES);
    db = createDb(testDb.urlFor("karta_app"), "5s");
    registry = createLayerRegistry(db, {
      dataSchema: "karta_data",
      jobs: createJobService(db, fakeQueue()),
    });
    teams = createTeamService(db);
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  const owner = (statement: string) => testDb.query("superuser", statement);

  const refused = (p: Promise<unknown>) =>
    p.then(
      () => {
        throw new Error("expected an ApiError");
      },
      (e: unknown) => {
        if (!(e instanceof ApiError)) throw e;
        return { status: e.status, code: e.code, message: e.message, details: e.details };
      },
    );

  async function ruleOn(layerId: string, teamName: string, rule: unknown): Promise<string> {
    const team = await teams.create({ name: teamName });
    await owner(
      `insert into karta.permissions (team_id, layer_id, action, row_filter)
       values ('${team.id}', '${layerId}', 'read', '${JSON.stringify(rule)}'::jsonb)`,
    );
    return team.id;
  }

  it("adds a column the owner added later, and bumps the revision", async () => {
    const layer = await registry.registerTable({ schema: "town", table: "trees" });
    await owner("alter table town.trees add column girth integer");
    const { layer: after, columns } = await registry.refresh(layer.id, null);
    expect(after.revision).toBe(layer.revision + 1);
    expect(after.attributes.map((a) => a.name)).toEqual([
      "id",
      "species",
      "height",
      "planted",
      "girth",
    ]);
    expect(columns).toMatchObject({
      added: ["girth"],
      removed: [],
      retyped: [],
      removedPermissions: [],
      reset: [],
      styleWarnings: [],
    });
  });

  it("reports a changed type and a style that reads a dropped column, without refusing", async () => {
    const layer = (await registry.list()).find((l) => l.sourceTable === "trees");
    if (!layer?.defaultStyleId) throw new Error("no layer");
    await owner(
      `update karta.styles set spec = jsonb_set(spec, '{layers,0,paint,circle-radius}',
         '["get", "girth"]'::jsonb) where id = '${layer.defaultStyleId}'`,
    );
    await owner("alter table town.trees drop column girth, alter column height type integer");
    const { columns } = await registry.refresh(layer.id, null);
    expect(columns).toMatchObject({ added: [], removed: ["girth"], retyped: ["height"] });
    expect(columns?.styleWarnings).toEqual([
      { styleId: layer.defaultStyleId, styleName: "Default", columns: ["girth"] },
    ]);
  });

  it("refuses when a row rule or the time attribute uses a dropped column, then removes them when allowed", async () => {
    const layer = (await registry.list()).find((l) => l.sourceTable === "trees");
    if (!layer) throw new Error("no layer");
    const teamId = await ruleOn(layer.id, "Foresters", {
      attr: "species",
      op: "eq",
      value: "oak",
    });
    await owner(
      `insert into karta.permissions (team_id, layer_id, action)
       values ('${teamId}', '${layer.id}', 'export'), ('${teamId}', '${layer.id}', 'write')`,
    );
    await registry.update(layer.id, { timeAttribute: "planted" }, null);
    expect((await teams.permissions(teamId))[0]?.ruleFits).toBe(true);

    await owner("alter table town.trees drop column species, drop column planted");
    // Before any refresh the stored rule already no longer fits: the panel says so.
    expect((await teams.permissions(teamId))[0]?.ruleFits).toBe(false);

    const revision = (await registry.get(layer.id)).revision;
    const error = await refused(registry.refresh(layer.id, null));
    expect(error).toMatchObject({ status: 409, code: "columns_no_longer_fit" });
    expect(error.message).toContain('"planted", "species"');
    expect(error.details).toMatchObject({
      missing: ["planted", "species"],
      permissions: [{ teamId, teamName: "Foresters", action: "read" }],
      featureIdColumn: null,
      timeAttribute: "planted",
    });
    // Nothing changed: not the revision, not the columns, not the rule.
    const untouched = await registry.get(layer.id);
    expect(untouched.revision).toBe(revision);
    expect(untouched.attributes.map((a) => a.name)).toContain("species");
    expect(await teams.permissions(teamId)).toHaveLength(1);

    const { layer: after, columns } = await registry.refresh(layer.id, null, {
      allowDroppedColumns: true,
    });
    expect(after).toMatchObject({ revision: revision + 1, timeAttribute: null });
    expect(after.attributes.map((a) => a.name)).toEqual(["id", "height"]);
    expect(columns?.removedPermissions).toMatchObject([{ teamId, teamName: "Foresters" }]);
    expect(columns?.reset).toEqual(["time_attribute"]);
    // Fail closed: the team lost the layer, it did not gain the whole of it.
    expect(await teams.permissions(teamId)).toEqual([]);
    // Its export and write went too, so a later read can't bring them back (D-168).
    const { rows } = await testDb.query(
      "superuser",
      "select action from karta.permissions where team_id = $1",
      [teamId],
    );
    expect(rows).toEqual([]);
  });

  it("keeps field settings over a dropped column, which has them again when it returns (D-158)", async () => {
    await owner(`
      create table town.signs (id integer primary key, area numeric, name text, geom geometry(Point, 4326));
      grant select on town.signs to karta_app;`);
    const { id, revision } = await registry.registerTable({ schema: "town", table: "signs" });
    const fields = [
      { name: "area", label: "Area", format: { decimals: 1, suffix: " ha" } },
      { name: "name", popup: false },
    ];
    const set = await registry.update(id, { fields, popupTitle: "area" }, null);
    expect(set).toMatchObject({ fields, popupTitle: "area", revision });
    expect(fieldViews(set).map((f) => f.name)).toEqual(["area", "name"]);

    await owner("alter table town.signs drop column area");
    const { layer: without } = await registry.refresh(id, null);
    expect(without).toMatchObject({ fields, popupTitle: "area" });
    expect(fieldViews(without)).toEqual([{ name: "name", kind: "text", popup: false }]);
    expect(popupTitleOf(without)).toBeNull();

    // Back as text: the label applies again, the number format does not.
    await owner("alter table town.signs add column area text");
    const { layer: text } = await registry.refresh(id, null);
    expect(fieldViews(text)[0]).toEqual({ name: "area", kind: "text", label: "Area" });
    expect(popupTitleOf(text)).toBe("area");

    await owner("alter table town.signs drop column area, add column area numeric");
    const { layer: back } = await registry.refresh(id, null);
    expect(fieldViews(back)[0]).toEqual({ ...fields[0], kind: "number" });
  });

  it("refuses a geometry of another family, and a table it can no longer read", async () => {
    const paths = await registry.registerTable({ schema: "town", table: "paths" });
    await owner(
      "insert into town.paths values (2, 'b', ST_SetSRID(ST_MakeLine(ST_MakePoint(10, 50), ST_MakePoint(11, 51)), 4326))",
    );
    // Geometry(Geometry) stays the generic family: rows of any kind are fine.
    await registry.refresh(paths.id, null);
    await owner(
      "delete from town.paths where id = 1; alter table town.paths alter column geom type geometry(LineString, 4326)",
    );
    expect(await refused(registry.refresh(paths.id, null))).toMatchObject({
      status: 409,
      code: "geometry_family_changed",
    });
    await owner("revoke select on town.paths from karta_app");
    expect(await refused(registry.refresh(paths.id, null))).toMatchObject({
      status: 409,
      code: "source_unreadable",
    });
  });
});
