/**
 * A publisher's own maps made public (D-170), against a real database: who may
 * switch one, who may still save it, and what stops them in between.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { CurrentUser } from "../auth/guard.js";
import { loadCatalog } from "../catalog/cache.js";
import { createCatalogueService } from "../catalogue/service.js";
import { createSettingsService } from "../catalogue/settings.js";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { ApiError, notAChoiceMessage } from "../errors.js";
import { createApiKeyService } from "../keys/service.js";
import { createPermissionService } from "../permissions/service.js";
import { addPerson, addTeam, type TestTeam } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { isPublicMapRead, isPublicRead, layerAccess } from "../tiles/access.js";
import {
  canEditMap,
  canEditMapWithoutClosed,
  createMapService,
  type MapActor,
  type MapJson,
  type MapLayerInput,
  type MapService,
} from "./service.js";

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
    key: undefined,
  });
  let count = 0;
  async function layer(visibility: "public" | "private" = "private"): Promise<string> {
    const name = `layer_${++count}`;
    const { rows } = await sql(
      `insert into karta.layers (slug, title, kind, source_type, source_schema, source_table,
         geometry_column, srid, visibility, mode)
       values ($1, $1, 'vector', 'upload', 'karta_data', $1, 'geom', 4326, $2, 'live')
       returning id`,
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

  describe("what is listed, and taken down (D-208)", () => {
    const listedSlugs = async () =>
      (await createCatalogueService(db).search({ type: "map", limit: 48 })).items.map(
        (i) => i.slug,
      );
    const setVisibility = (map: MapJson, to: "public" | "private", user: CurrentUser) =>
      maps.setVisibility(map.id, to, actor(user));

    it("lists what an admin makes public at once, and a publisher's map when an admin says so", async () => {
      const catalogue = createCatalogueService(db);
      const map = await publish(await mapOf(pat, await managed()));
      expect(map.listed).toBe(false);
      expect(await listedSlugs()).not.toContain(map.slug);
      // Its page is there for whoever has the link.
      expect(await catalogue.mapPage(map.slug)).toMatchObject({ title: "Map", listed: false });
      expect((await catalogue.sitemap()).map((e) => e.slug)).not.toContain(map.slug);

      expect(await failure(maps.setListed(map.id, true, actor(pat)))).toBe("403 admin_required");
      expect((await maps.setListed(map.id, true, actor(boss))).listed).toBe(true);
      expect(await listedSlugs()).toContain(map.slug);
      expect((await catalogue.sitemap()).map((e) => e.slug)).toContain(map.slug);
      // Saving keeps it; closing takes it out, for good.
      expect((await save(map, [])).listed).toBe(true);
      expect((await setVisibility(map, "private", pat)).listed).toBe(false);
      expect(await failure(maps.setListed(map.id, true, actor(boss)))).toBe("409 not_public");
      expect((await setVisibility(map, "public", pat)).listed).toBe(false);

      const own = await publish(await mapOf(boss, await layer()), boss);
      expect(own.listed).toBe(true);
      expect((await maps.setListed(own.id, false, actor(boss))).listed).toBe(false);
      // Public already: asking again changes nothing.
      expect((await setVisibility(own, "public", boss)).listed).toBe(false);
    });

    it("lists everything public while the setting says so, and only what is listed after", async () => {
      const catalogue = createCatalogueService(db);
      const settings = createSettingsService(db);
      const [open, closed] = [
        await publish(await mapOf(pat, await managed())),
        await mapOf(pat, await managed()),
      ];
      const own = await layer("public");
      const slugs = async () => (await catalogue.sitemap()).map((e) => e.slug);
      const { slug } = (await sql("select slug from karta.layers where id = $1", [own])).rows[0];
      expect(await slugs()).not.toContain(slug);
      await settings.updateCatalogue({ listAll: true });
      expect(await listedSlugs()).toContain(open.slug);
      expect(await listedSlugs()).not.toContain(closed.slug);
      expect(await slugs()).toEqual(expect.arrayContaining([open.slug, slug]));
      expect((await catalogue.mapPage(open.slug))?.listed).toBe(true);
      expect(await catalogue.layer(slug)).toBeDefined();
      await settings.updateCatalogue({ listAll: false });
      expect(await listedSlugs()).not.toContain(open.slug);
      expect(await catalogue.layer(slug)).toBeUndefined();
    });

    it("keeps a map private that an admin closed, until an admin opens it", async () => {
      const map = await publish(await mapOf(pat, await managed()));
      const closed = await setVisibility(map, "private", boss);
      expect(closed).toMatchObject({ visibility: "private", takenDown: true });
      expect(await failure(setVisibility(map, "public", pat))).toBe("403 taken_down");
      // They still work on it, and closing it again themselves lifts nothing.
      await maps.update(map.id, { title: "Mine" }, actor(pat));
      expect((await setVisibility(map, "private", pat)).takenDown).toBe(true);
      expect((await setVisibility(map, "public", boss)).takenDown).toBe(false);
      await setVisibility(map, "private", pat);
      expect(await failure(setVisibility(map, "public", pat))).toBe("no error");
    });

    it("holds nothing when an admin closes their own map, or one that was private", async () => {
      const own = await publish(await mapOf(boss, await layer()), boss);
      expect((await setVisibility(own, "private", boss)).takenDown).toBe(false);
      const map = await mapOf(pat, await managed());
      expect((await setVisibility(map, "private", boss)).takenDown).toBe(false);
    });

    it("knows in the catalog whose maps are by people with a team of their own", async () => {
      const [mine, others] = [await mapOf(other), await mapOf(pat)];
      await sql(
        "insert into karta.teams (name, personal, personal_user_id) values ('Olga', true, $1)",
        [other.id],
      );
      const { mapsBySlug } = await loadCatalog(db);
      expect(mapsBySlug.get(mine.slug)?.personal).toBe(true);
      expect(mapsBySlug.get(others.slug)?.personal).toBe(false);
    });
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
    expect(await failure(maps.update(map.id, { title: "x" }, actor(pat)))).toBe(
      "403 row_rule_admin_only",
    );
    // But for closing it.
    expect(await failure(maps.setVisibility(map.id, "private", actor(pat)))).toBe("no error");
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
      await failure(maps.setVisibility(map.id, "public", actor(pat))),
      await failure(maps.shareWithTeam(map.id, town.id, {}, async () => [], actor(pat))),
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

  it("lets the owner close or delete it whatever became of its layers, their role or teams", async () => {
    const gone = async () => {
      const id = await managed();
      const map = await mapOf(pat, id);
      await publish(map);
      await sql("delete from karta.permissions where layer_id = $1", [id]);
      await allow(quiet, id, ["read"], RULE);
      return map;
    };
    const [closed, deleted, keyed, shared] = [
      await gone(),
      await gone(),
      await gone(),
      await gone(),
    ];
    await sql("update karta.users set role = 'viewer' where id = $1", [pat.id]);
    await sql("delete from karta.team_members where user_id = $1 and team_id = $2", [
      pat.id,
      town.id,
    ]);
    expect((await maps.setVisibility(closed.id, "private", actor(pat))).visibility).toBe("private");
    await maps.remove(deleted.id, actor(pat));
    expect(await failure(maps.get(deleted.id))).toBe("404 map_not_found");
    // Not while an admin's key or share holds it, nor someone else's.
    await createApiKeyService(db).createMapKey(keyed.id, { name: "Key" }, boss.id);
    await sql(
      "insert into karta.map_teams (map_id, team_id, grants, granted_layer_ids) values ($1, $2, true, '{}')",
      [shared.id, quiet.id],
    );
    for (const map of [keyed, shared]) {
      for (const who of [pat, other]) {
        expect(await failure(maps.setVisibility(map.id, "private", actor(who)))).toBe(
          "403 admin_required",
        );
        expect(await failure(maps.remove(map.id, actor(who)))).toBe("403 admin_required");
      }
    }
  });

  describe("the layers a public map opens", () => {
    const anyone = { kind: "anonymous" } as const;
    /** What anyone reads through the map, and whether shared caches may keep it. */
    async function through(mapId: string, layerId: string) {
      const snapshot = await loadCatalog(db);
      const map = snapshot.mapsById.get(mapId);
      const found = snapshot.layersById.get(layerId);
      if (!map || !found) throw new Error("not in the catalog");
      const { read } = layerAccess(anyone, found, map, snapshot);
      expect(isPublicRead(found, map)).toBe(read);
      return { read, style: isPublicMapRead(map, snapshot.layersById) };
    }
    const setLayer = (id: string, visibility: string) =>
      sql("update karta.layers set visibility = $2 where id = $1", [id, visibility]);
    const opened = async (mapId: string): Promise<string[]> =>
      (await sql("select opened_layer_ids from karta.maps where id = $1", [mapId])).rows[0]
        .opened_layer_ids;

    it("are a publisher's own: another team's layer closes when that team makes it private", async () => {
      const [mine, theirs] = [await managed(), await layer("public")];
      const map = await mapOf(pat, mine, theirs);
      expect(await opened(map.id)).toEqual([]);
      await publish(map);
      expect(await opened(map.id)).toEqual([mine]);
      const picture = "aaaaaaaa-0000-4000-8000-0000000000f1";
      await sql(
        "update karta.maps set thumbnail_id = $2, thumbnail_type = 'image/png' where id = $1",
        [map.id, picture],
      );
      const catalogue = createCatalogueService(db);
      await maps.setListed(map.id, true, actor(boss));
      expect(await through(map.id, theirs)).toEqual({ read: true, style: true });
      expect(await catalogue.thumbnailType(picture)).toBe("image/png");

      await setLayer(theirs, "private");
      expect(await through(map.id, theirs)).toEqual({ read: false, style: false });
      expect((await through(map.id, mine)).read).toBe(true);
      // Its picture may show the layer.
      expect(await catalogue.thumbnailType(picture)).toBeUndefined();
      expect((await catalogue.mapPage(map.slug))?.thumbnailId).toBeNull();
      const item = (await catalogue.search({ type: "map", limit: 48 })).items.find(
        (i) => i.slug === map.slug,
      );
      expect(item).toMatchObject({ thumbnailUrl: null });

      // An admin's save opens them all.
      await save(map, [mine, theirs], boss);
      expect(await opened(map.id)).toEqual([mine, theirs]);
      expect(await through(map.id, theirs)).toEqual({ read: true, style: true });
      expect(await catalogue.thumbnailType(picture)).toBe("image/png");
      await maps.setVisibility(map.id, "private", actor(boss));
      expect(await opened(map.id)).toEqual([]);
      expect((await through(map.id, mine)).read).toBe(false);
    });

    it("list the titles of their layers, without a hidden one (D-198)", async () => {
      const [mine, theirs] = [await managed(), await layer("public")];
      await sql("update karta.layers set title = 'Mine' where id = $1", [mine]);
      await sql("update karta.layers set title = 'Theirs' where id = $1", [theirs]);
      const map = await mapOf(pat, theirs, mine);
      const titles = async (who: CurrentUser) =>
        (await maps.list(actor(who))).find((m) => m.id === map.id)?.layerTitles;
      expect(await titles(pat)).toEqual(["Mine", "Theirs"]);
      await sql("update karta.layers set visibility = 'private' where id = $1", [theirs]);
      expect(await titles(pat)).toEqual(["Mine"]);
      expect(await titles(boss)).toEqual(["Mine", "Theirs"]);
    });

    it("tell nothing of a hidden layer's filter, nor check or lose it; its group stays the owner's", async () => {
      const [mine, theirs] = [await managed(), await layer("public")];
      await sql("update karta.layers set attributes = $2 where id = $1", [
        theirs,
        JSON.stringify([{ name: "kind", type: "text" }]),
      ]);
      const [A, B] = ["a", "b"].map((c) => `${c.repeat(8)}-0000-4000-8000-000000000001`);
      if (!A || !B) throw new Error("No ids.");
      const groups = [
        { id: A, title: "Theirs", folded: false },
        { id: B, title: "Mine", folded: true },
      ];
      const start = await mapOf(pat, theirs, mine);
      const rows = (filter: unknown) =>
        [
          { layerId: theirs, styleId: null, visible: true, opacity: 1, groupId: A, filter },
          { layerId: mine, styleId: null, visible: true, opacity: 1, groupId: B },
        ] as MapLayerInput[];
      const map = await maps.replace(
        start.id,
        { ...start, groups, layers: rows(RULE) },
        actor(pat),
      );
      expect(map.layers[0]?.filter).toEqual(RULE);
      await publish(map);
      await setLayer(theirs, "private");

      // Another reader: neither the layer, nor the group that held only it.
      const seen = await maps.get(map.id, actor(eddy));
      expect(seen.groups.map((g) => g.id)).toEqual([B]);
      const own = await maps.get(map.id, actor(pat));
      expect(own.groups).toHaveLength(2);
      expect(own.layers[0]).toMatchObject({ groupId: A, filter: null, filterProblem: null });
      const copy = await maps.duplicate(map.id, undefined, pat.id, actor(pat));
      expect(copy.groups.map((g) => g.id)).toEqual([B]);

      // Private again, the owner may save it. A filter they guess at isn't checked:
      // the answer would tell them which attributes the layer has.
      await maps.setVisibility(map.id, "private", actor(pat));
      const { revision } = await maps.get(map.id);
      const saved = await maps.replace(
        map.id,
        { ...own, revision, layers: rows({ attr: "guess", op: "is_null" }) },
        actor(pat),
      );
      expect(saved.layers[0]).toMatchObject({ layer: { title: null }, filter: null });
      // Other readers of the map would otherwise see every row.
      const { rows: stored } = await sql(
        "select filter from karta.map_layers where map_id = $1 and layer_id = $2",
        [map.id, theirs],
      );
      expect(stored).toEqual([{ filter: RULE }]);
    });

    it("hide the rest: its name and picture, from readers and from an owner who can't read it", async () => {
      const [mine, theirs] = [await managed(), await layer("public")];
      const map = await mapOf(pat, theirs, mine);
      await publish(map);
      await sql(
        "update karta.maps set thumbnail_id = $2, thumbnail_type = 'image/png' where id = $1",
        [map.id, "aaaaaaaa-0000-4000-8000-0000000000f3"],
      );
      const { title } = (await maps.get(map.id)).layers[0]?.layer ?? {};
      const summary = async (who: CurrentUser) =>
        (await maps.list(actor(who))).find((m) => m.id === map.id);
      const seen = async (who: CurrentUser) => {
        const got = await maps.get(map.id, actor(who));
        return got.layers.map((l) => [l.layerId, l.closed, l.layer.title === null]);
      };
      expect(await seen(eddy)).toEqual([
        [theirs, false, false],
        [mine, false, false],
      ]);
      expect(await maps.thumbnailOf(map.id, actor(eddy))).not.toBeNull();

      await setLayer(theirs, "private");
      // Someone else: nothing of it.
      expect(await seen(eddy)).toEqual([[mine, false, false]]);
      expect(JSON.stringify(await maps.get(map.id, actor(eddy)))).not.toContain(theirs);
      expect(await maps.thumbnailOf(map.id, actor(eddy))).toBeNull();
      expect(await summary(eddy)).toMatchObject({ thumbnailUrl: null, panelThumbnailUrl: null });
      // The owner: that it is there, not what it is.
      const own = await maps.get(map.id, actor(pat));
      expect(own.layers[0]).toMatchObject({
        layerId: theirs,
        closed: true,
        styleName: null,
        layer: { id: theirs, slug: null, title: null, geometryType: null, kind: null },
      });
      expect(JSON.stringify(own)).not.toContain(title);
      expect(await maps.thumbnailOf(map.id, actor(pat))).toBeNull();
      expect(await summary(pat)).toMatchObject({ panelThumbnailUrl: null });
      // Their copy leaves it out.
      const copy = await maps.duplicate(map.id, undefined, pat.id, actor(pat));
      expect(copy.layers.map((l) => l.layerId)).toEqual([mine]);
      const choices = await maps.teamChoices(map.id, async (_, ids) => [...ids], actor(pat));
      expect(choices[0]?.unreadable.map((l) => l.title === null)).toEqual([true, false]);
      // An admin sees it all.
      expect(await seen(boss)).toEqual([
        [theirs, true, false],
        [mine, false, false],
      ]);

      // Whoever may read the layer itself sees it, but not the picture.
      await allow(town, theirs, ["read"]);
      expect(await seen(eddy)).toEqual([
        [theirs, true, false],
        [mine, false, false],
      ]);
      expect(await maps.thumbnailOf(map.id, actor(eddy))).toBeNull();
      expect((await maps.get(map.id, actor(pat))).layers[0]).toMatchObject({
        closed: true,
        layer: { title },
      });
      expect(await maps.thumbnailOf(map.id, actor(pat))).not.toBeNull();
    });

    it("show the picture only to who reads them whole, or sent it themselves (D-223)", async () => {
      const ruled = await layer();
      const map = await mapOf(pat, ruled);
      const picture = "aaaaaaaa-0000-4000-8000-0000000000f4";
      await sql(
        "update karta.maps set thumbnail_id = $2, thumbnail_type = 'image/png' where id = $1",
        [map.id, picture],
      );
      const share = (team: TestTeam, granted: string[] | null) =>
        sql(
          `insert into karta.map_teams (map_id, team_id, grants, granted_layer_ids)
           values ($1, $2, $3, $4)
           on conflict (map_id, team_id) do update set grants = $3, granted_layer_ids = $4`,
          [map.id, team.id, granted !== null, granted ?? []],
        );
      const forget = () => sql("delete from karta.permissions where layer_id = $1", [ruled]);
      /** As the map itself, the list and the picture's own address say it: always the same. */
      const shown = async (who: CurrentUser) => {
        const listed = (await maps.list(actor(who))).find((m) => m.id === map.id);
        const one = await maps.get(map.id, actor(who));
        const answers = [
          (await maps.thumbnailOf(map.id, actor(who))) !== null,
          ...[one, listed].flatMap((m) => [m?.thumbnailUrl != null, m?.panelThumbnailUrl != null]),
        ];
        expect(new Set(answers).size).toBe(1);
        return answers[0];
      };
      await share(town, null);
      await allow(town, ruled, ["read"], RULE);
      expect(await shown(eddy)).toBe(false);
      expect(await shown(boss)).toBe(true);

      // An admin's share grants nothing to a team that has a rule of its own (D-168).
      await share(town, [ruled]);
      expect(await shown(eddy)).toBe(false);
      await forget();
      expect(await shown(eddy)).toBe(true);

      // Of several teams, one that reads it whole is enough.
      await share(town, null);
      await allow(town, ruled, ["read"], RULE);
      await allow(quiet, ruled, ["read"]);
      expect(await shown(pat)).toBe(true);
      expect(await shown(eddy)).toBe(false);

      // The owner under a rule: only the very picture they sent.
      await sql("delete from karta.permissions where layer_id = $1 and team_id = $2", [
        ruled,
        quiet.id,
      ]);
      const sent = (by: CurrentUser, thumbnail: string) =>
        sql(
          `insert into karta.audit_events
             (actor_id, action, entity_type, entity_id, method, route, status, details)
           values ($1, 'set_thumbnail', 'map', $2, 'PUT', '/api/maps/:id/thumbnail', 200, $3)`,
          [by.id, map.id, JSON.stringify({ thumbnail })],
        );
      expect(await shown(pat)).toBe(false);
      await sent(pat, "aaaaaaaa-0000-4000-8000-0000000000f5");
      await sent(boss, picture);
      expect(await shown(pat)).toBe(false);
      await sent(pat, picture);
      expect(await shown(pat)).toBe(true);
      expect(await shown(eddy)).toBe(false);
      // Not once they read nothing of a layer.
      await forget();
      expect(await shown(pat)).toBe(false);

      // An admin makes the map public: everyone reads the layer whole through it.
      await allow(town, ruled, ["read"], RULE);
      await maps.setVisibility(map.id, "public", actor(boss));
      expect(await shown(eddy)).toBe(true);
      expect(await createCatalogueService(db).thumbnailType(picture)).toBe("image/png");
    });

    it("let the owner take off one that closed, and nothing more than before", async () => {
      const [mine, theirs] = [await managed(), await layer("public")];
      const map = await mapOf(pat, mine, theirs);
      await publish(map);
      const states = async () => {
        const m = await maps.get(map.id, actor(pat));
        const state = {
          ...m,
          ownerId: pat.id,
          adminShared: m.teams.some((team) => team.grants),
        };
        return [canEditMap(state, pat), canEditMapWithoutClosed(state, pat)];
      };
      expect(await states()).toEqual([true, false]);
      await setLayer(theirs, "private");
      // A row rule on the closed layer doesn't matter: the map doesn't bypass it.
      await allow(quiet, theirs, ["read"], RULE);
      expect(await states()).toEqual([false, true]);
      // It may not stay, and nothing else changes while it does.
      expect(await failure(save(map, [mine, theirs]))).toBe("403 make_public_required");
      expect(await failure(maps.update(map.id, { title: "x" }, actor(pat)))).toBe(
        "403 make_public_required",
      );
      expect((await save(map, [mine])).layers.map((l) => l.layerId)).toEqual([mine]);
      expect(await opened(map.id)).toEqual([mine]);
      expect(await states()).toEqual([true, false]);
    });

    it("keep refusing a save when more than a closed layer is in the way", async () => {
      const setup = async () => {
        const [mine, theirs] = [await managed(), await layer("public")];
        const map = await mapOf(pat, mine, theirs);
        await publish(map);
        await setLayer(theirs, "private");
        return { map, mine, theirs };
      };
      // A row rule on a layer that stays, or that the map opens and would lose.
      const ruled = await setup();
      await allow(quiet, ruled.mine, ["read"], RULE);
      expect(await failure(save(ruled.map, [ruled.mine]))).toBe("403 row_rule_admin_only");
      expect(await failure(save(ruled.map, []))).toBe("403 row_rule_admin_only");
      // A layer an admin opened.
      const byAdmin = await setup();
      await publish(byAdmin.map, boss);
      expect(await failure(save(byAdmin.map, [byAdmin.mine]))).toBe("403 make_public_required");
      // A map key, an admin's share, the team's switch.
      const keyed = await setup();
      await createApiKeyService(db).createMapKey(keyed.map.id, { name: "Key" }, boss.id);
      expect(await failure(save(keyed.map, [keyed.mine]))).toBe("403 admin_required");
      const shared = await setup();
      await sql(
        "insert into karta.map_teams (map_id, team_id, grants, granted_layer_ids) values ($1, $2, true, '{}')",
        [shared.map.id, quiet.id],
      );
      expect(await failure(save(shared.map, [shared.mine]))).toBe("403 admin_required");
      const switched = await setup();
      await sql("update karta.teams set can_make_public = false");
      expect(await failure(save(switched.map, [switched.mine]))).toBe("403 make_public_required");
      // Someone else's.
      expect(await failure(save(switched.map, [switched.mine], other))).toBe("403 admin_required");
    });

    it("follow each save, and stay as they were when only the title changes", async () => {
      const [mine, more, theirs] = [await managed(), await managed(), await layer("public")];
      const map = await mapOf(pat, mine);
      await publish(map);
      await save(map, [theirs, more]);
      expect(await opened(map.id)).toEqual([more]);
      await maps.update(map.id, { title: "New" }, actor(boss));
      expect(await opened(map.id)).toEqual([more]);
      // An admin's own switch opens public layers too: they stay if they turn private.
      await publish(map, boss);
      expect(await opened(map.id)).toEqual([theirs, more]);
      await setLayer(theirs, "private");
      expect((await through(map.id, theirs)).read).toBe(true);
    });

    it("are named when a row rule is given on one of them, and in the layer's maps", async () => {
      const [mine, theirs] = [await managed(), await managed()];
      await setLayer(theirs, "public");
      const map = await mapOf(pat, mine, theirs);
      const permissions = createPermissionService(db);
      const opens = async (id: string, who = pat) => {
        const using = await maps.usingLayer(id, actor(who));
        return [using.maps.map((m) => m.opensLayer), using.otherOpening];
      };
      expect(await permissions.publicMapsOpening(mine)).toEqual([]);
      expect(await opens(mine)).toEqual([[false], 0]);
      await publish(map);
      expect(await permissions.publicMapsOpening(mine)).toEqual([
        { id: map.id, slug: map.slug, title: "Map" },
      ]);
      expect(await permissions.publicMapsOpening(theirs)).toEqual([]);
      expect(await opens(mine)).toEqual([[true], 0]);
      expect(await opens(theirs)).toEqual([[false], 0]);
    });
  });

  it("says nothing of a layer they can't read, whatever style is sent with it", async () => {
    const missing = "aaaaaaaa-0000-4000-8000-0000000000f2";
    const hidden = await layer();
    const blind: MapActor = { ...actor(pat), unreadable: async (ids) => [...ids] };
    const map = await mapOf(pat);
    const answer = async (layerId: string) => {
      const layers = [{ layerId, styleId: missing, visible: true, opacity: 1 }];
      const errors = await Promise.all([
        maps.replace(map.id, { ...map, layers }, blind).catch((e) => e),
        maps.create({ title: "x", layerIds: [layerId] }, pat.id, blind).catch((e) => e),
      ]);
      return errors.map((e) => `${e.status} ${e.code} ${e.message}`.replaceAll(layerId, "ID"));
    };
    const expected = Array(2).fill(`422 layer_not_found ${notAChoiceMessage("layer")}`);
    expect(await answer(hidden)).toEqual(expected);
    expect(await answer(missing)).toEqual(expected);
  });

  it("locks the person before the map, so changing a person never deadlocks with it", async () => {
    const map = await mapOf(pat, await managed());
    const keys = createApiKeyService(db);
    const share = (who: CurrentUser) =>
      maps.shareWithTeam(map.id, town.id, { userId: who.id }, async () => [], actor(who));
    const changes: [CurrentUser, () => Promise<unknown>][] = [
      [boss, () => maps.update(map.id, { title: "x" }, actor(boss))],
      [boss, () => maps.setVisibility(map.id, "private", actor(boss))],
      [boss, () => maps.unshareTeam(map.id, quiet.id, actor(boss))],
      [
        boss,
        () =>
          maps.setThumbnail(map.id, { id: map.id, type: "image/png", chosen: true }, actor(boss)),
      ],
      [pat, () => share(pat)],
      [boss, () => share(boss)],
      [boss, () => keys.createMapKey(map.id, { name: "Key" }, boss.id)],
    ];
    for (const [who, change] of changes) {
      const client = await db.$client.connect();
      let changing: Promise<string>;
      try {
        await client.query("begin");
        await client.query("select 1 from karta.users where id = $1 for update", [who.id]);
        changing = failure(change());
        await new Promise((r) => setTimeout(r, 150));
        // As deleting the person does with the maps they own; refused if the change holds it.
        await client.query("select 1 from karta.maps where id = $1 for update nowait", [map.id]);
        await client.query("commit");
      } finally {
        client.release();
      }
      expect(await changing).toBe("no error");
    }
  });

  it("answers a change that PostgreSQL ended to break a deadlock", async () => {
    const id = await managed();
    const map = await mapOf(pat, id);
    const client = await db.$client.connect();
    let publishing: Promise<string>;
    try {
      await client.query("begin");
      await client.query("select 1 from karta.layers where id = $1 for update", [id]);
      let runs = 0;
      const counting = createMapService({
        ...db,
        transaction: (work: Parameters<Db["transaction"]>[0]) => {
          runs++;
          return db.transaction(work);
        },
      } as unknown as Db);
      // It holds the map and waits for the layer: first, so it is the one that is ended.
      publishing = failure(counting.setVisibility(map.id, "public", actor(pat)));
      await new Promise((r) => setTimeout(r, 300));
      await client.query("select 1 from karta.maps where id = $1 for update", [map.id]);
      await client.query("commit");
      expect(await publishing).toBe("no error");
      expect(runs).toBe(2);
    } finally {
      client.release();
    }
    expect((await maps.get(map.id)).visibility).toBe("public");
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
    // Someone else's map stops them from deleting the layer; an admin is never stopped.
    const blocking = (list: typeof seen.maps) =>
      list.filter((m) => m.blocksDelete).map((m) => m.id);
    expect(blocking(seen.maps)).toEqual([open.id]);
    expect(blocking((await maps.usingLayer(id, actor(boss))).maps)).toEqual([]);
    expect(seen.maps.filter((m) => m.opensLayer).map((m) => m.id)).toEqual([open.id]);
    expect(JSON.stringify(seen)).not.toContain(hidden.id);
    expect((await maps.usingLayer(id)).otherMaps).toBe(0);
    expect(await failure(maps.usingLayer(id, actor(eddy)))).toBe("404 layer_not_found");
  });
});
