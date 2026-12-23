/**
 * Upgrading a filled 0.3.0 database to roles and teams (D-165, D-166): everyone
 * reads, exports and edits exactly what they did, through the same ids.
 */
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadCatalog } from "../catalog/cache.js";
import { canExport } from "../exports/access.js";
import { createPermissionService } from "../permissions/service.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { canReadMap, layerAccess } from "../tiles/access.js";
import type { TileCaller } from "../tiles/types.js";
import { createDb, type Db } from "./client.js";
import { setupDatabase } from "./setup.js";

const MIGRATIONS = fileURLToPath(new URL("../../migrations", import.meta.url));

/** Applies the first `count` migrations only, as an older release would have. */
async function migrateTo(testDb: TestDatabase, count: number): Promise<void> {
  const folder = await mkdtemp(join(tmpdir(), "karta-migrations-"));
  const client = new pg.Client({ connectionString: testDb.urlFor("karta_owner") });
  try {
    await cp(MIGRATIONS, folder, { recursive: true });
    const file = join(folder, "meta/_journal.json");
    const journal = JSON.parse(await readFile(file, "utf8")) as { entries: unknown[] };
    await writeFile(file, JSON.stringify({ ...journal, entries: journal.entries.slice(0, count) }));
    await client.connect();
    await migrate(drizzle(client), {
      migrationsFolder: folder,
      migrationsSchema: "karta",
      migrationsTable: "schema_migrations",
    });
  } finally {
    await client.end();
    await rm(folder, { recursive: true, force: true });
  }
}

/** Fixed ids, so a comparison before and after is a comparison of the same things. */
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ROLE = { admin: 1, boss: 2, viewer: 3, editor: 4, west: 5, stray: 6, empty: 7, misfit: 8 };
const LAYER = { parks: 11, roads: 12, wells: 13, cached: 14, open: 15 };
const MAP = { granted: 21, owned: 22, closed: 23, shown: 24 };
const USERS: Record<string, { n: number; role: keyof typeof ROLE; status?: string }> = {
  ada: { n: 31, role: "admin" },
  bo: { n: 32, role: "boss" },
  vic: { n: 33, role: "viewer" },
  ed: { n: 34, role: "editor" },
  wes: { n: 35, role: "west" },
  sty: { n: 36, role: "stray" },
  emi: { n: 37, role: "empty" },
  mis: { n: 38, role: "misfit" },
  dis: { n: 39, role: "editor", status: "disabled" },
};
const WEST = { attr: "region", op: "eq", value: "West" };
const EAST = { attr: "region", op: "eq", value: "East" };
const GONE = { attr: "gone", op: "eq", value: 1 };

const PERMISSIONS: [keyof typeof ROLE, keyof typeof LAYER, string, unknown?][] = [
  ["viewer", "parks", "read"],
  ["viewer", "roads", "read", EAST],
  ["viewer", "roads", "export"],
  ["editor", "parks", "read"],
  ["editor", "parks", "write"],
  ["editor", "parks", "export"],
  ["editor", "wells", "read", WEST],
  ["editor", "wells", "write"],
  ["editor", "cached", "read"],
  ["west", "roads", "read", WEST],
  ["west", "wells", "read", WEST],
  ["west", "wells", "export"],
  // Write and export without read: they never meant anything.
  ["stray", "parks", "write"],
  ["stray", "parks", "export"],
  ["stray", "roads", "read"],
  // Rules that deny: one names a lost attribute, one is on a cached layer.
  ["misfit", "parks", "read", GONE],
  ["misfit", "parks", "write"],
  ["misfit", "cached", "read", WEST],
  // On an admin role: no meaning either.
  ["boss", "parks", "read", WEST],
];
/** Whether the fixture's role reads the layer by a permission of its own, fitting or not. */
const hasRead = (role: string, layer: string) =>
  PERMISSIONS.some(([r, l, a]) => r === role && l === layer && a === "read");
const SHARES: [keyof typeof MAP, keyof typeof ROLE, boolean][] = [
  ["granted", "empty", true],
  ["granted", "west", true],
  ["granted", "misfit", true],
  ["owned", "empty", false],
  ["owned", "viewer", false],
  ["granted", "boss", true],
];
const MAP_LAYERS: Record<keyof typeof MAP, (keyof typeof LAYER)[]> = {
  granted: ["parks", "roads", "wells"],
  owned: ["parks", "cached"],
  closed: ["wells"],
  shown: ["wells", "open", "parks"],
};

async function fill(testDb: TestDatabase): Promise<void> {
  const q = (sql: string, params: unknown[]) => testDb.query("superuser", sql, params);
  for (const [i, name] of ["Field", "field", "FIELD", "Field (2)"].entries()) {
    await q(
      "insert into karta.roles (id, name, created_at) values ($1, $2, now() + $3 * interval '1 s')",
      [id(90 + i), name, i],
    );
  }
  for (const [name, n] of Object.entries(ROLE)) {
    const isAdmin = name === "admin" || name === "boss";
    await q("insert into karta.roles (id, name, is_admin) values ($1, $2, $3)", [
      id(n),
      `Role ${name}`,
      isAdmin,
    ]);
  }
  for (const [name, { n, role, status = "active" }] of Object.entries(USERS)) {
    await q(
      "insert into karta.users (id, name, email, role_id, status) values ($1, $2, $3, $4, $5)",
      [id(n), name, `${name}@example.test`, id(ROLE[role]), status],
    );
    await q(
      `insert into karta.api_keys (name, kind, user_id, prefix, key_hash)
       values ($1, 'personal', $2, $1, $1)`,
      [name, id(n)],
    );
  }
  for (const [name, n] of Object.entries(LAYER)) {
    await q(
      `insert into karta.layers (id, slug, title, kind, source_type, source_schema, source_table,
         geometry_column, srid, attributes, mode, cache_max_age_seconds, visibility)
       values ($1, $2, $2, 'vector', 'upload', 'karta_data', $2, 'geom', 4326,
         '[{"name":"region","type":"text"}]', $3::karta.layer_mode, 3600, $4)`,
      [id(n), name, name === "cached" ? "cached" : "live", name === "open" ? "public" : "private"],
    );
  }
  for (const [role, layer, action, rule] of PERMISSIONS) {
    await q(
      "insert into karta.permissions (role_id, layer_id, action, row_filter) values ($1, $2, $3, $4)",
      [id(ROLE[role]), id(LAYER[layer]), action, rule ?? null],
    );
  }
  for (const [name, n] of Object.entries(MAP)) {
    await q("insert into karta.maps (id, slug, title, owner_id) values ($1, $2, $2, $3)", [
      id(n),
      name,
      // Vic's own map holds a layer their role cannot read.
      id(name === "closed" ? 33 : 31),
    ]);
    for (const [position, layer] of MAP_LAYERS[name as keyof typeof MAP].entries()) {
      await q("insert into karta.map_layers (map_id, layer_id, position) values ($1, $2, $3)", [
        id(n),
        id(LAYER[layer]),
        position,
      ]);
    }
  }
  for (const [map, role, grants] of SHARES) {
    await q(
      "insert into karta.map_roles (map_id, role_id, grants, created_by) values ($1, $2, $3, $4)",
      [id(MAP[map]), id(ROLE[role]), grants, id(31)],
    );
  }
  await q("update karta.maps set visibility = 'public' where id = $1", [id(MAP.shown)]);
}

type Answer = "none" | "whole" | object;

/** Everything one user may do: each layer read alone and through each map, exported, edited. */
type Reach = Record<string, Answer | boolean>;

/** 0.3.0's rules (D-083, D-085, D-086, D-099, D-125, D-133), from the fixture alone. */
function reachBefore(name: string): Reach {
  const { n, role, status } = USERS[name] as (typeof USERS)[string];
  const isAdmin = role === "admin" || role === "boss";
  const reach: Reach = {};
  const permission = (layer: string, action: string) =>
    PERMISSIONS.find(([r, l, a]) => r === role && l === layer && a === action);
  const own = (layer: string): Answer => {
    const rule = permission(layer, "read");
    if (!rule) return "none";
    if (rule[3] === undefined) return "whole";
    return layer === "cached" || rule[3] === GONE ? "none" : (rule[3] as object);
  };
  for (const layer of Object.keys(LAYER)) {
    const open = layer === "open";
    const read = isAdmin || open ? "whole" : own(layer);
    reach[`read ${layer}`] = read;
    reach[`export ${layer}`] =
      isAdmin || open ? "whole" : permission(layer, "export") ? own(layer) : "none";
    reach[`write ${layer}`] =
      isAdmin || (permission(layer, "write") !== undefined && own(layer) !== "none");
    for (const map of Object.keys(MAP) as (keyof typeof MAP)[]) {
      const held = (MAP_LAYERS[map] as string[]).includes(layer);
      const share = SHARES.find(([m, r]) => m === map && r === role);
      const everyone = map === "shown" && held;
      reach[`read ${layer} via ${map}`] = everyone
        ? "whole"
        : !isAdmin && !open && held && share?.[2] && !permission(layer, "read")
          ? "whole"
          : read;
    }
  }
  for (const map of Object.keys(MAP)) {
    const shared = SHARES.some(([m, r]) => m === map && r === role);
    const owner = map === "closed" ? 33 : 31;
    reach[`open ${map}`] = isAdmin || shared || owner === n || map === "shown";
  }
  // A disabled user's key reads public layers and maps only; their session is refused.
  if (status === "disabled") {
    for (const key of Object.keys(reach)) {
      if (key === "open shown" || MAP_LAYERS.shown.some((l) => key === `read ${l} via shown`)) {
        continue;
      }
      if (key.startsWith("read") && !key.startsWith("read open")) reach[key] = "none";
      if (key.startsWith("open")) reach[key] = false;
    }
  }
  return reach;
}

/** The same, asked of today's code on the upgraded database, as the user's personal key. */
async function reachAfter(db: Db, name: string): Promise<Reach> {
  const catalog = await loadCatalog(db, () => {});
  const key = catalog.apiKeysByHash.get(name);
  if (!key) throw new Error(`no key for ${name}`);
  const caller: TileCaller = { kind: "key", key };
  const user = {
    id: key.userId ?? "",
    role: key.userRole ?? "viewer",
    isAdmin: key.userIsAdmin,
    teams: key.userTeamIds.map((team) => ({ id: team, name: "" })),
  };
  const permissions = createPermissionService(db);
  const answer = (rule: unknown): Answer => (rule === null ? "whole" : (rule as object));
  const reach: Reach = {};
  for (const [name, n] of Object.entries(LAYER)) {
    const layer = catalog.layersById.get(id(n));
    if (!layer) throw new Error(`no layer ${name}`);
    const read = (via?: string) => {
      const access = layerAccess(
        caller,
        layer,
        via ? catalog.mapsBySlug.get(via) : undefined,
        catalog,
      );
      return access.read ? answer(access.rowFilter) : "none";
    };
    reach[`read ${name}`] = read();
    for (const map of Object.keys(MAP)) reach[`read ${name} via ${map}`] = read(map);
    const exported = canExport(user, layer, catalog);
    reach[`export ${name}`] = exported.ok ? answer(exported.rule) : "none";
    reach[`write ${name}`] =
      (await permissions.access(user, [layer])).get(layer.id)?.write ?? false;
  }
  for (const map of Object.keys(MAP)) {
    const cached = catalog.mapsBySlug.get(map);
    if (!cached) throw new Error(`no map ${map}`);
    reach[`open ${map}`] = canReadMap(caller, cached);
  }
  return reach;
}

const JOURNAL_0_3_0 = 27;

describe.skipIf(!adminUrl).each([
  ["0.3.0", JOURNAL_0_3_0],
  ["the migration just before", JOURNAL_0_3_0 + 1],
])("upgrading to roles and teams from %s (integration)", (_, count) => {
  let testDb: TestDatabase;
  let db: Db;
  const rows = async (sql: string) => (await testDb.query("superuser", sql)).rows;
  const setup = () =>
    setupDatabase({ migrationDatabaseUrl: testDb.urlFor("karta_owner"), dataSchema: "karta_data" });
  let permissionIds: unknown[];

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await migrateTo(testDb, count);
    await fill(testDb);
    permissionIds = await rows(
      `select p.id from karta.permissions p join karta.roles r on r.id = p.role_id
       where not r.is_admin and exists (select 1 from karta.permissions q
         where q.role_id = p.role_id and q.layer_id = p.layer_id and q.action = 'read')
       order by p.id`,
    );
    await setup();
    db = createDb(testDb.urlFor("karta_app"), "15s");
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  it.each(Object.keys(USERS))("leaves what %s reads, exports and edits as it was", async (name) => {
    expect(await reachAfter(db, name)).toEqual(reachBefore(name));
  });

  it("gives each person the role that fits what they could do", async () => {
    const people = await rows("select name, role, status from karta.users order by name");
    expect(Object.fromEntries(people.map((p) => [p.name, p.role]))).toEqual({
      ada: "admin",
      bo: "admin",
      vic: "viewer",
      ed: "editor",
      dis: "editor",
      wes: "viewer",
      // Write without read is no editing.
      sty: "viewer",
      emi: "viewer",
      // Their rule denies today; whoever repairs it gives the editing back.
      mis: "editor",
    });
    expect(people.filter((p) => p.status === "disabled").map((p) => p.name)).toEqual(["dis"]);
  });

  it("turns each other role into a team with the same id, name and members", async () => {
    const teams = await rows(
      "select id, name, description from karta.teams where name like 'Role %' order by id",
    );
    expect(teams).toEqual(
      Object.entries(ROLE)
        .filter(([name]) => name !== "admin" && name !== "boss")
        .map(([name, n]) => ({ id: id(n), name: `Role ${name}`, description: null })),
    );
    for (const { n, role } of Object.values(USERS)) {
      const isAdmin = role === "admin" || role === "boss";
      const { rows: found } = await testDb.query(
        "superuser",
        "select team_id from karta.team_members where user_id = $1",
        [id(n)],
      );
      expect(found).toEqual(isAdmin ? [] : [{ team_id: id(ROLE[role]) }]);
    }
  });

  it("keeps every permission and share but those of admin roles, and export or write without read", async () => {
    expect(await rows("select id from karta.permissions order by id")).toEqual(permissionIds);
    const shares = await rows("select map_id, team_id, grants, created_by from karta.map_teams");
    expect(shares).toHaveLength(SHARES.filter(([, role]) => role !== "boss").length);
    expect(shares.every((s) => s.created_by === id(31))).toBe(true);
  });

  it("grants through each admin's share the layers it gives today (D-168)", async () => {
    const shares = await rows("select map_id, team_id, granted_layer_ids from karta.map_teams");
    const expected = SHARES.filter(([, role]) => role !== "boss").map(([map, role, grants]) => ({
      map_id: id(MAP[map]),
      team_id: id(ROLE[role]),
      granted_layer_ids: grants
        ? MAP_LAYERS[map].filter((l) => !hasRead(role, l)).map((l) => id(LAYER[l]))
        : [],
    }));
    expect(shares).toHaveLength(expected.length);
    expect(shares).toEqual(expect.arrayContaining(expected));
  });

  it("lets each public map keep opening every layer on it (D-170)", async () => {
    const maps = await rows("select slug, opened_layer_ids from karta.maps order by slug");
    const none = Object.keys(MAP).filter((name) => name !== "shown");
    expect(maps).toEqual(
      [
        ...none.map((slug) => ({ slug, opened_layer_ids: [] as string[] })),
        { slug: "shown", opened_layer_ids: MAP_LAYERS.shown.map((l) => id(LAYER[l])) },
      ].sort((a, b) => (a.slug < b.slug ? -1 : 1)),
    );
  });

  it("renames teams whose names differ only by case, the oldest first", async () => {
    const names = await rows("select name from karta.teams where name ilike 'field%' order by id");
    // "field (2)" was taken already.
    expect(names.map((n) => n.name)).toEqual(["Field", "field (3)", "FIELD (4)", "Field (2)"]);
    await expect(
      testDb.query("superuser", "insert into karta.teams (name) values ('FIELD')"),
    ).rejects.toMatchObject({ code: "23505" });
  });

  it("leaves no name of the old model behind", async () => {
    const names = await rows(
      `select conname as name from pg_constraint where connamespace = 'karta'::regnamespace
       union all select relname from pg_class where relnamespace = 'karta'::regnamespace
       union all select c.relname || '.' || a.attname from pg_attribute a
         join pg_class c on c.oid = a.attrelid
         where c.relnamespace = 'karta'::regnamespace and c.relkind = 'r' and a.attnum > 0 and not a.attisdropped`,
    );
    expect(names.map((n) => n.name).filter((n) => /roles|role_id/.test(n))).toEqual([]);
  });

  it("has the same structure and grants as a new database", async () => {
    const fresh = await createTestDatabase();
    try {
      await setupDatabase({
        migrationDatabaseUrl: fresh.urlFor("karta_owner"),
        dataSchema: "karta_data",
      });
      const tables = "('users', 'teams', 'team_members', 'permissions', 'map_teams')";
      const structure = `
        select 'constraint' as kind, conname as name, pg_get_constraintdef(oid) as is from pg_constraint
          where conrelid in (select oid from pg_class where relnamespace = 'karta'::regnamespace and relname in ${tables})
        union all select 'index', indexname, indexdef from pg_indexes
          where schemaname = 'karta' and tablename in ${tables}
        union all select 'grant', table_name || ' ' || grantee, privilege_type
          from information_schema.role_table_grants
          where table_schema = 'karta' and table_name in ${tables}
        order by 1, 2, 3`;
      const upgraded = await rows(structure);
      expect(upgraded).toEqual((await fresh.query("superuser", structure)).rows);
      const granted = (name: string) =>
        upgraded.filter((r) => r.kind === "grant" && r.name === name).map((r) => r.is);
      expect(granted("team_members karta_app")).toEqual(["DELETE", "INSERT", "SELECT", "UPDATE"]);
      expect(granted("permissions karta_worker")).toEqual(["DELETE", "INSERT", "SELECT"]);
      // Only the id, by a grant on the column (D-169).
      expect(granted("teams karta_worker")).toEqual([]);
    } finally {
      await fresh.drop();
    }
  });

  it("runs once: a second start changes nothing", async () => {
    const all = "select id, role::text from karta.users order by id";
    const before = await rows(all);
    await setup();
    expect(await rows(all)).toEqual(before);
  });
});
