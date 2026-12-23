/**
 * A publisher's own maps made public (D-170), against a real database: who may
 * switch one, who may still save it, and what stops them in between.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { CurrentUser } from "../auth/guard.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { ApiError } from "../errors.js";
import { addPerson, addTeam, type TestTeam } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { createMapService, type MapActor, type MapJson, type MapService } from "./service.js";

async function failure(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ApiError) return `${e.status} ${e.code}`;
    throw e;
  }
  return "no error";
}

describe.skipIf(!adminUrl)("publishers' public maps (integration, D-170)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let maps: MapService;
  let town: TestTeam;
  let quiet: TestTeam;
  let pat: CurrentUser;
  let boss: CurrentUser;
  let eddy: CurrentUser;
  let other: CurrentUser;

  const sql = (text: string, values: unknown[] = []) => testDb.query("superuser", text, values);
  const actor = (user: CurrentUser): MapActor => ({
    id: user.id,
    isAdmin: user.isAdmin,
    teamIds: user.teams.map((t) => t.id),
    unreadable: async () => [],
  });
  let count = 0;
  async function layer(visibility: "public" | "private" = "private"): Promise<string> {
    const name = `layer_${++count}`;
    const { rows } = await sql(
      `insert into karta.layers (slug, title, kind, source_type, visibility, mode)
       values ($1, $1, 'raster', 'upload', $2, 'live') returning id`,
      [name, visibility],
    );
    return rows[0].id;
  }
  const allow = (team: TestTeam, layerId: string, actions: string[], rule: unknown = null) =>
    Promise.all(
      actions.map((action) =>
        sql(
          `insert into karta.permissions (team_id, layer_id, action, row_filter)
           values ($1, $2, $3::karta.permission_action, $4)`,
          [team.id, layerId, action, rule === null ? null : JSON.stringify(rule)],
        ),
      ),
    );
  async function managed(team = town): Promise<string> {
    const id = await layer();
    await allow(team, id, ["read", "manage"]);
    return id;
  }
  const mapOf = (user: CurrentUser, ...layerIds: string[]) =>
    maps.create({ title: "Map", layerIds }, user.id, actor(user));
  const publish = (map: MapJson, user = pat) => maps.setVisibility(map.id, "public", actor(user));
  const save = async (map: MapJson, layerIds: string[], user = pat) => {
    const { revision, slug, title, description, basemapId, noBasemap, view } = await maps.get(
      map.id,
    );
    return maps.replace(
      map.id,
      {
        revision,
        slug,
        title,
        description,
        basemapId,
        noBasemap,
        view,
        layers: layerIds.map((layerId) => ({ layerId, styleId: null, visible: true, opacity: 1 })),
      },
      actor(user),
    );
  };
  const RULE = { attr: "kind", op: "eq", value: "big" };

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    db = createDb(testDb.urlFor("karta_app"), "5s");
    maps = createMapService(db);
    town = await addTeam(testDb, "Town");
    quiet = await addTeam(testDb, "Quiet");
    pat = await addPerson(testDb, "Pat", "publisher", [town, quiet]);
    boss = await addPerson(testDb, "Boss", "admin");
    eddy = await addPerson(testDb, "Eddy", "editor", [town]);
    other = await addPerson(testDb, "Olga", "publisher", [town]);
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });
  beforeEach(async () => {
    await sql("update karta.teams set can_make_public = (name = 'Town')");
    await sql("update karta.users set role = 'publisher' where id = $1", [pat.id]);
    await sql(
      "insert into karta.team_members (team_id, user_id) values ($1, $2) on conflict do nothing",
      [town.id, pat.id],
    );
  });

  it("switches their own map both ways, and edits it while it is public", async () => {
    const [mine, open, more] = [await managed(), await layer("public"), await managed()];
    const map = await mapOf(pat, mine, open);
    expect(map.publishable).toBe(true);
    expect((await publish(map)).visibility).toBe("public");
    await maps.update(map.id, { title: "Better" }, actor(pat));
    expect((await save(map, [open, mine, more])).layers).toHaveLength(3);
    await maps.checkEditable(map.id, actor(pat));
    expect((await maps.setVisibility(map.id, "private", actor(pat))).visibility).toBe("private");
    await publish(map);
    await maps.remove(map.id, actor(pat));
  });

  it("refuses a layer they don't manage, or manage through a team without the switch", async () => {
    const [foreign, readOnly, silent] = [await layer(), await layer(), await managed(quiet)];
    await allow(town, readOnly, ["read"]);
    for (const id of [foreign, readOnly, silent]) {
      const map = await mapOf(pat, await managed(), id);
      expect(map.publishable).toBe(false);
      expect(await failure(publish(map))).toBe("403 make_public_required");
      expect((await maps.get(map.id)).visibility).toBe("private");
    }
    // One team manages it, another has the switch: neither is enough alone.
    await allow(town, silent, ["read"]);
    expect(await failure(publish(await mapOf(pat, silent)))).toBe("403 make_public_required");
  });

  it("refuses to bypass a row rule, whoever's, and says so only when nothing else is in the way", async () => {
    const ruled = await managed();
    await allow(quiet, ruled, ["read"], RULE);
    const map = await mapOf(pat, ruled);
    expect(await failure(publish(map))).toBe("403 row_rule_admin_only");
    const foreign = await layer();
    await allow(quiet, foreign, ["read"], RULE);
    expect(await failure(publish(await mapOf(pat, foreign)))).toBe("403 make_public_required");
    // An admin may, and then the owner can't touch it.
    await publish(map, boss);
    expect((await maps.get(map.id, actor(pat))).publishable).toBe(false);
    expect(await failure(maps.setVisibility(map.id, "private", actor(pat)))).toBe(
      "403 row_rule_admin_only",
    );
    expect(await failure(maps.update(map.id, { title: "x" }, actor(pat)))).toBe(
      "403 row_rule_admin_only",
    );
  });

  it("keeps a public map from gaining a layer they could not make public", async () => {
    const mine = await managed();
    const map = await mapOf(pat, mine);
    await publish(map);
    const [foreign, ruled] = [await layer(), await managed()];
    await allow(quiet, ruled, ["read"], RULE);
    expect(await failure(save(map, [mine, foreign]))).toBe("403 make_public_required");
    expect(await failure(save(map, [mine, ruled]))).toBe("403 row_rule_admin_only");
    expect((await maps.get(map.id)).layers.map((l) => l.layerId)).toEqual([mine]);
    // Nor by taking out the layer in the way in the same save: it is public now.
    await publish(await mapOf(pat, await layer("public")));
    await sql("delete from karta.permissions where layer_id = $1", [mine]);
    expect(await failure(save(map, []))).toBe("403 make_public_required");
  });

  it("stops at once when the switch, the role or the team goes", async () => {
    const map = await mapOf(pat, await managed());
    await publish(map);
    const attempts = async () => [
      await failure(maps.update(map.id, { title: "x" }, actor(pat))),
      await failure(maps.setVisibility(map.id, "private", actor(pat))),
      await failure(maps.remove(map.id, actor(pat))),
      await failure(maps.checkEditable(map.id, actor(pat))),
      (await maps.list(actor(pat))).find((m) => m.id === map.id)?.publishable,
    ];
    const refused = [...Array(4).fill("403 make_public_required"), false];
    await sql("update karta.teams set can_make_public = false");
    expect(await attempts()).toEqual(refused);
    await sql("update karta.teams set can_make_public = true where id = $1", [town.id]);
    await sql("update karta.users set role = 'editor' where id = $1", [pat.id]);
    expect(await attempts()).toEqual(refused);
    await sql("update karta.users set role = 'publisher' where id = $1", [pat.id]);
    await sql("delete from karta.team_members where team_id = $1 and user_id = $2", [
      town.id,
      pat.id,
    ]);
    expect(await attempts()).toEqual(refused);
  });

  it("is for the owner: not a colleague, an editor, nor someone who was an admin", async () => {
    const id = await managed();
    const map = await mapOf(pat, id);
    expect(await failure(publish(map, other))).toBe("404 map_not_found");
    await publish(map);
    expect(await failure(maps.setVisibility(map.id, "private", actor(other)))).toBe(
      "403 admin_required",
    );
    expect(await failure(publish(await mapOf(eddy, id), eddy))).toBe("403 make_public_required");
    // The session said admin; the database says publisher.
    const stale = { ...other, role: "admin" as const, isAdmin: true };
    expect(await failure(maps.setVisibility(map.id, "private", actor(stale)))).toBe(
      "403 admin_required",
    );
  });

  it("leaves a map with a key, or an admin's share, to admins", async () => {
    const map = await mapOf(pat, await managed());
    await sql(
      "insert into karta.map_teams (map_id, team_id, grants, granted_layer_ids) values ($1, $2, true, '{}')",
      [map.id, quiet.id],
    );
    expect(await failure(publish(map))).toBe("403 admin_required");
  });

  it("waits for a row rule being given, and then refuses", async () => {
    const id = await managed();
    const map = await mapOf(pat, id);
    const client = await db.$client.connect();
    let publishing: Promise<string>;
    try {
      // As the permission service does: under the layer's lock.
      await client.query("begin");
      await client.query("select 1 from karta.layers where id = $1 for update", [id]);
      publishing = failure(publish(map));
      await new Promise((r) => setTimeout(r, 200));
      await client.query(
        `insert into karta.permissions (team_id, layer_id, action, row_filter)
         values ($1, $2, 'read', $3)`,
        [quiet.id, id, JSON.stringify(RULE)],
      );
      await client.query("commit");
    } finally {
      client.release();
    }
    expect(await publishing).toBe("403 row_rule_admin_only");
  });

  it("counts, and doesn't name, the maps of a layer that they can't read", async () => {
    const id = await managed();
    const mine = await mapOf(pat, id);
    const hidden = await mapOf(boss, id);
    const open = await mapOf(boss, id);
    await publish(open, boss);
    const seen = await maps.usingLayer(id, actor(pat));
    expect(seen.maps.map((m) => m.id).sort()).toEqual([mine.id, open.id].sort());
    expect(seen.otherMaps).toBe(1);
    expect(JSON.stringify(seen)).not.toContain(hidden.id);
    expect((await maps.usingLayer(id)).otherMaps).toBe(0);
    expect(await failure(maps.usingLayer(id, actor(eddy)))).toBe("404 layer_not_found");
  });
});
