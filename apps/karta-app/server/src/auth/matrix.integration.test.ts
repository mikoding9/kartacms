/**
 * Who may call what (D-169 to D-171): every operation of the admin API, called
 * for real as seven people, against one written table. A route without a row
 * fails. Each call gets its own layer, map, upload and so on, so that a change
 * by one person is never seen by the next.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { API_GROUP } from "../openapi/groups.js";
import type { RouteDoc } from "../openapi/types.js";
import { addUploadLayer, givePermission, TEST_APP_URL, testApi } from "../testing/api.js";
import { addPerson, addTeam, type TestTeam } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";

/**
 * - `viewer`, `editor`: read the layer and see the map through the team Readers.
 * - `manager`: a publisher in Planners, which manages the layer.
 * - `outsider`: a publisher whose team manages another layer and doesn't read this one.
 * - `ruled`: a publisher in Planners too, but on the layer they ask for
 *   Planners has a row rule (and a stray `manage` beside it).
 */
const PEOPLE = ["viewer", "editor", "manager", "outsider", "ruled", "admin"] as const;
type Person = (typeof PEOPLE)[number];

/**
 * What each gets, in the order of PEOPLE: `2xx` for an answer below 400, else
 * the status. Someone signed out gets 401 everywhere but on public routes.
 */
const EXPECTED: Record<string, string> = {
  // One's own account.
  getMe: "2xx 2xx 2xx 2xx 2xx 2xx",
  updateMe: "2xx 2xx 2xx 2xx 2xx 2xx",
  getStats: "2xx 2xx 2xx 2xx 2xx 2xx",
  streamEvents: "2xx 2xx 2xx 2xx 2xx 2xx",
  createTileToken: "2xx 2xx 2xx 2xx 2xx 2xx",
  listApiKeys: "2xx 2xx 2xx 2xx 2xx 2xx",
  createPersonalApiKey: "2xx 2xx 2xx 2xx 2xx 2xx",
  // Someone else's.
  revokeApiKey: "404 404 404 404 404 2xx",
  createMapApiKey: "403 403 403 403 403 2xx",

  // Layers: reading.
  listLayers: "2xx 2xx 2xx 2xx 2xx 2xx",
  getLayer: "2xx 2xx 2xx 404 2xx 2xx",
  listStyles: "2xx 2xx 2xx 404 2xx 2xx",
  getStyle: "2xx 2xx 2xx 404 2xx 2xx",
  listLayerItems: "2xx 2xx 2xx 404 2xx 2xx",
  countLayerItems: "2xx 2xx 2xx 404 2xx 2xx",
  getLayerItem: "2xx 2xx 2xx 404 2xx 2xx",
  // Layers: managing.
  updateLayer: "403 403 2xx 404 403 2xx",
  deleteLayer: "403 403 2xx 404 403 2xx",
  getLayerFeatureSettings: "403 403 2xx 404 403 2xx",
  refreshLayer: "403 403 2xx 404 403 2xx",
  getLayerCache: "403 403 2xx 404 403 2xx",
  emptyLayerCache: "403 403 2xx 404 403 2xx",
  publishLayer: "403 403 2xx 404 403 2xx",
  listLayerBuilds: "403 403 2xx 404 403 2xx",
  listLayerFiles: "403 403 2xx 404 403 2xx",
  // Not a raster: 409 to those who may ask.
  reprocessRaster: "403 403 409 404 403 409",
  listLayerEdits: "403 403 2xx 404 403 2xx",
  listLayerMaps: "403 403 2xx 404 403 2xx",
  downloadLayerUpload: "403 403 2xx 404 403 2xx",
  setLayerThumbnail: "403 403 2xx 404 403 2xx",
  createStyle: "403 403 2xx 404 403 2xx",
  updateStyle: "403 403 2xx 404 403 2xx",
  deleteStyle: "403 403 2xx 404 403 2xx",
  setDefaultStyle: "403 403 2xx 404 403 2xx",
  getAttributeStats: "403 403 2xx 404 403 2xx",
  // Layers: admins.
  listPostgisSources: "403 403 403 403 403 2xx",
  registerLayer: "403 403 403 403 403 2xx",
  // Let through, and refused for its address.
  probeRemoteSource: "403 403 403 403 403 400",
  createRemoteLayer: "403 403 403 403 403 2xx",
  // Not a remote layer: 409 to an admin.
  updateRemoteSource: "403 403 403 403 403 409",
  listLayerPermissions: "403 403 403 403 403 2xx",
  putLayerPermission: "403 403 403 403 403 2xx",
  deleteLayerPermission: "403 403 403 403 403 2xx",

  // Features: Planners may also edit and export, Readers only read.
  createLayerItem: "403 403 2xx 404 2xx 2xx",
  updateLayerItem: "403 403 2xx 404 2xx 2xx",
  deleteLayerItem: "403 403 2xx 404 2xx 2xx",
  estimateExport: "403 403 2xx 404 2xx 2xx",
  createExport: "403 403 2xx 404 2xx 2xx",
  // Not a raster.
  downloadRasterCog: "404 404 404 404 404 404",
  // Someone else's export.
  listExports: "2xx 2xx 2xx 2xx 2xx 2xx",
  getExport: "404 404 404 404 404 2xx",
  // Finished: 409 to an admin.
  cancelExport: "404 404 404 404 404 409",
  deleteExport: "404 404 404 404 404 2xx",
  downloadExport: "404 404 404 404 404 2xx",

  // Someone else's map, shared with Readers and Planners.
  listMaps: "2xx 2xx 2xx 2xx 2xx 2xx",
  createMap: "2xx 2xx 2xx 2xx 2xx 2xx",
  getMap: "2xx 2xx 2xx 404 2xx 2xx",
  duplicateMap: "2xx 2xx 2xx 404 2xx 2xx",
  getMapThumbnail: "2xx 2xx 2xx 404 2xx 2xx",
  saveMap: "403 403 403 404 403 2xx",
  updateMap: "403 403 403 404 403 2xx",
  deleteMap: "403 403 403 404 403 2xx",
  setMapThumbnail: "403 403 403 404 403 2xx",
  listMapTeamChoices: "403 403 403 404 403 2xx",
  shareMapWithTeam: "403 403 403 404 403 2xx",
  unshareMapWithTeam: "403 403 403 404 403 2xx",
  setMapVisibility: "403 403 403 404 403 2xx",

  // Uploads of Planners, started by someone else, and a job of a managed layer.
  getUploadSettings: "403 403 2xx 2xx 2xx 2xx",
  listUploads: "403 403 2xx 2xx 2xx 2xx",
  createUpload: "403 403 2xx 403 2xx 2xx",
  getUpload: "403 403 2xx 404 2xx 2xx",
  // Sent whole, so it has no parts: 409 to an admin.
  signUploadParts: "403 403 403 404 403 409",
  completeUpload: "403 403 403 404 403 2xx",
  abortUpload: "403 403 2xx 404 2xx 2xx",
  deleteUpload: "403 403 2xx 404 2xx 2xx",
  listJobs: "403 403 2xx 2xx 2xx 2xx",
  getJob: "403 403 2xx 404 404 2xx",
  cancelJob: "403 403 2xx 404 404 2xx",
  retryJob: "403 403 2xx 404 404 2xx",

  // What maps are made with: anyone picks, admins change.
  listBasemaps: "2xx 2xx 2xx 2xx 2xx 2xx",
  checkBasemap: "403 403 403 403 403 2xx",
  createBasemap: "403 403 403 403 403 2xx",
  updateBasemap: "403 403 403 403 403 2xx",
  setDefaultBasemap: "403 403 403 403 403 2xx",
  deleteBasemap: "403 403 403 403 403 2xx",
  listSpriteSets: "2xx 2xx 2xx 2xx 2xx 2xx",
  getSpriteIconSvg: "2xx 2xx 2xx 2xx 2xx 2xx",
  createSpriteSet: "403 403 403 403 403 2xx",
  updateSpriteSet: "403 403 403 403 403 2xx",
  deleteSpriteSet: "403 403 403 403 403 2xx",
  addSpriteIcons: "403 403 403 403 403 2xx",
  renameSpriteIcon: "403 403 403 403 403 2xx",
  deleteSpriteIcon: "403 403 403 403 403 2xx",
  listFonts: "2xx 2xx 2xx 2xx 2xx 2xx",
  uploadFont: "403 403 403 403 403 2xx",
  deleteFont: "403 403 403 403 403 2xx",

  // People, teams, settings, the audit log.
  listUsers: "403 403 403 403 403 2xx",
  createUser: "403 403 403 403 403 2xx",
  updateUser: "403 403 403 403 403 2xx",
  createUserLink: "403 403 403 403 403 2xx",
  deleteUser: "403 403 403 403 403 2xx",
  listTeams: "403 403 403 403 403 2xx",
  createTeam: "403 403 403 403 403 2xx",
  getTeam: "403 403 403 403 403 2xx",
  updateTeam: "403 403 403 403 403 2xx",
  deleteTeam: "403 403 403 403 403 2xx",
  listTeamPermissions: "403 403 403 403 403 2xx",
  addTeamMember: "403 403 403 403 403 2xx",
  removeTeamMember: "403 403 403 403 403 2xx",
  getCatalogueSettings: "403 403 403 403 403 2xx",
  updateCatalogueSettings: "403 403 403 403 403 2xx",
  listAuditEvents: "403 403 403 403 403 2xx",
};

/** Routes that ask for no session: the same for everyone, signed out too. */
const PUBLIC: Record<string, number> = {
  apiHealth: 200,
  apiOpenApi: 200,
  // better-auth answers these; a stand-in does here.
  signIn: 200,
  signInSso: 200,
  signOut: 200,
  getSession: 200,
  // An unknown link.
  getInvitation: 404,
  acceptInvitation: 404,
  // Email is off in this app.
  requestPasswordReset: 404,
};

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><path d="M0 0h1v1z"/></svg>';
const TILES = "https://tiles.example/{z}/{x}/{y}.png";

describe("the table", () => {
  it("has a row for every operation, and no other", () => {
    const operations = API_GROUP.routes.map((r) => r.operationId).sort();
    expect([...Object.keys(EXPECTED), ...Object.keys(PUBLIC)].sort()).toEqual(operations);
    for (const [id, row] of Object.entries(EXPECTED)) {
      expect(row, id).toMatch(/^((2xx|4\d\d) ){5}(2xx|4\d\d)$/);
    }
  });
});

describe.skipIf(!adminUrl)("who may call what (integration, D-171)", () => {
  let testDb: TestDatabase;
  let db: Db;
  let api: ReturnType<typeof testApi>;
  let readers: TestTeam;
  let planners: TestTeam;
  let others: TestTeam;
  /** Owns the maps, exports and keys, and started the uploads: nobody who asks. */
  let owner: string;
  const people = {} as Record<Person, string>;

  const sql = async (text: string, params?: unknown[]) =>
    (await testDb.query("superuser", text, params)).rows;
  const idOf = async (text: string, params?: unknown[]): Promise<string> =>
    (await sql(`${text} returning id`, params))[0].id;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    await sql(`create schema city;
      grant usage on schema city to karta_app;
      alter default privileges in schema city grant select on tables to karta_app;`);
    readers = await addTeam(testDb, "Readers");
    planners = await addTeam(testDb, "Planners");
    others = await addTeam(testDb, "Others");
    owner = (await addPerson(testDb, "Olive", "publisher", [planners])).id;
    people.viewer = (await addPerson(testDb, "Vic", "viewer", [readers])).id;
    people.editor = (await addPerson(testDb, "Ed", "editor", [readers])).id;
    people.manager = (await addPerson(testDb, "Mia", "publisher", [planners])).id;
    people.outsider = (await addPerson(testDb, "Otto", "publisher", [others])).id;
    people.ruled = (await addPerson(testDb, "Rui", "publisher", [planners])).id;
    people.admin = (await addPerson(testDb, "Ada", "admin")).id;
    db = createDb(testDb.urlFor("karta_app"), "10s");
    api = testApi(db);
    const elsewhere = await addUploadLayer(testDb);
    await givePermission(testDb, others.id, elsewhere.id, ["read", "manage"]);
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  // --- What each call asks for, made for it alone. ---

  async function newUpload(status = "uploaded"): Promise<string> {
    const id = randomUUID();
    const key = `uploads/${id}/points.geojson`;
    await sql(
      `insert into karta.uploads (id, storage_key, filename, size, content_type, status, uploaded_by, team_id)
       values ($1, $2, 'points.geojson', 10, 'application/geo+json', $3::karta.upload_status, $4, $5)`,
      [id, key, status, owner, planners.id],
    );
    api.storage.objects.set(key, 10);
    return id;
  }

  async function newLayer(person: Person | null): Promise<string> {
    const { id } = await addUploadLayer(testDb, { id: await newUpload() });
    await givePermission(testDb, readers.id, id, ["read"]);
    await givePermission(
      testDb,
      planners.id,
      id,
      ["read", "export", "write", "manage"],
      person === "ruled" ? { attr: "region", op: "eq", value: "West" } : null,
    );
    return id;
  }

  async function newMap(person: Person | null): Promise<string> {
    const id = await idOf(
      `insert into karta.maps (slug, title, owner_id, thumbnail_id, thumbnail_type)
       values ($1, 'Plan', $2, gen_random_uuid(), 'image/png')`,
      [`plan-${randomUUID()}`, owner],
    );
    const [map] = await sql("select thumbnail_id from karta.maps where id = $1", [id]);
    await api.storage.put(`thumbnails/${map.thumbnail_id}`, PNG);
    await sql("insert into karta.map_layers (map_id, layer_id, position) values ($1, $2, 0)", [
      id,
      await newLayer(person),
    ]);
    for (const team of [readers, planners]) {
      await sql("insert into karta.map_teams (map_id, team_id, grants) values ($1, $2, false)", [
        id,
        team.id,
      ]);
    }
    return id;
  }

  async function newExport(): Promise<string> {
    const id = randomUUID();
    const done = await idOf(
      `insert into karta.jobs (type, status, payload, created_by, finished_at)
       values ('export', 'succeeded', '{}', $1, now())`,
      [owner],
    );
    await sql(
      `insert into karta.exports (id, layer_id, job_id, requested_by, format, crs, layer_revision,
         storage_key, filename, expires_at, size_bytes)
       values ($1, $2, $3, $4, 'geojson', 'EPSG:4326', 1, $5, 'a.geojson', now() + interval '1 day', 9)`,
      [id, await newLayer(null), done, owner, `exports/${id}`],
    );
    api.storage.objects.set(`exports/${id}`, 9);
    return id;
  }

  const newJob = async (status: string, person: Person | null) => {
    const layer = await newLayer(person);
    return idOf(
      `insert into karta.jobs (type, status, layer_id, payload, created_by)
       values ('tile_cache_purge', $1::karta.job_status, $2, $3, $4)`,
      [status, layer, JSON.stringify({ layer_id: layer, scope: "all" }), owner],
    );
  };

  async function newIcon() {
    const name = randomUUID().slice(0, 13);
    const set = await idOf("insert into karta.sprite_sets (name, slug) values ($1, $1)", [name]);
    const key = `sprites/${name}/pin.svg`;
    await api.storage.put(key, SVG);
    const icon = await idOf(
      "insert into karta.icons (sprite_set_id, name, storage_key) values ($1, 'pin', $2)",
      [set, key],
    );
    return { set, icon };
  }

  const newPerson = async () => (await addPerson(testDb, `P${randomUUID()}`, "viewer")).id;
  const newTeam = async () => (await addTeam(testDb, `T${randomUUID()}`)).id;

  /** The path's parameters. */
  async function params(route: RouteDoc, person: Person | null): Promise<Record<string, string>> {
    const [, group] = route.path.split("/");
    switch (group) {
      case "layers": {
        if (!route.path.includes(":id")) return {};
        const id = await newLayer(person);
        const styleId = await idOf(
          "insert into karta.styles (layer_id, name, spec) values ($1, 'Second', '{\"layers\":[]}')",
          [id],
        );
        return { id, styleId, name: "name", teamId: readers.id, fid: "1" };
      }
      case "maps":
        return route.path.includes(":id") ? { id: await newMap(person), teamId: readers.id } : {};
      case "uploads": {
        const status = ["signUploadParts", "completeUpload", "abortUpload"].includes(
          route.operationId,
        )
          ? "pending"
          : "uploaded";
        return { id: await newUpload(status) };
      }
      case "jobs":
        return { id: await newJob(route.operationId === "retryJob" ? "failed" : "queued", person) };
      case "exports":
        return { id: await newExport() };
      case "api-keys":
        return {
          id: await idOf(
            `insert into karta.api_keys (name, kind, user_id, prefix, key_hash)
             values ('k', 'personal', $1, $2, $2)`,
            [owner, randomUUID()],
          ),
        };
      case "basemaps":
        return {
          id: await idOf(
            "insert into karta.basemaps (name, type, url) values ($1, 'raster_tiles', $2)",
            [randomUUID(), TILES],
          ),
        };
      case "sprite-sets": {
        const { set, icon } = await newIcon();
        return { id: set, iconId: icon };
      }
      case "fonts":
        return {
          id: await idOf(
            "insert into karta.fonts (filename, source_key, name, status) values ('a.ttf', $1, $1, 'ready')",
            [randomUUID()],
          ),
        };
      case "users":
        return { id: await newPerson() };
      case "teams":
        return { id: await newTeam(), userId: await newPerson() };
      default:
        return { token: "nope" };
    }
  }

  /** The body, where the route takes one. */
  async function body(
    route: RouteDoc,
    p: Record<string, string>,
  ): Promise<{ json: unknown } | { form: FormData } | { png: true } | undefined> {
    const file = (name: string, content: string | Uint8Array<ArrayBuffer>) => {
      const form = new FormData();
      form.append("file", new File([content], name));
      return { form };
    };
    const [map] =
      route.operationId === "saveMap"
        ? await sql("select * from karta.maps where id = $1", [p.id])
        : [];
    const point = { type: "Point", coordinates: [13.4, 52.5] };
    const bodies: Record<string, unknown> = {
      updateMe: { name: "New name" },
      createTileToken: {},
      createPersonalApiKey: { name: "Mine" },
      createMapApiKey: { name: "Site" },
      updateLayer: { title: "New title" },
      refreshLayer: {},
      publishLayer: {},
      reprocessRaster: { settings: { kind: "imagery" } },
      createStyle: { name: "Third" },
      updateStyle: { name: "Renamed" },
      registerLayer: { schema: "city", table: p.table },
      probeRemoteSource: { protocol: "xyz", url: "https://tiles.example/no-placeholders" },
      createRemoteLayer: { title: "Aerial", protocol: "xyz", url: TILES },
      updateRemoteSource: { url: TILES },
      putLayerPermission: { rowFilter: null },
      createLayerItem: { properties: { name: "C", region: "West" }, geometry: point },
      updateLayerItem: { properties: { name: "B" } },
      estimateExport: {},
      createExport: { format: "geojson" },
      createMap: { title: "New map" },
      saveMap: map && {
        revision: map.revision,
        slug: map.slug,
        title: "Saved",
        basemapId: null,
        noBasemap: false,
        view: null,
        layers: [],
      },
      updateMap: { title: "Patched" },
      duplicateMap: {},
      shareMapWithTeam: {},
      setMapVisibility: { visibility: "private" },
      createUpload: {
        filename: "new.geojson",
        size: 10,
        contentType: "application/geo+json",
        teamId: planners.id,
      },
      signUploadParts: { partNumbers: [1] },
      completeUpload: {},
      checkBasemap: { type: "raster_tiles", url: TILES },
      createBasemap: { name: randomUUID(), type: "raster_tiles", url: TILES },
      updateBasemap: { attribution: "Someone" },
      createSpriteSet: { name: randomUUID() },
      updateSpriteSet: { name: randomUUID() },
      renameSpriteIcon: { name: "marker" },
      createUser: { name: "New", email: `${randomUUID()}@example.test`, role: "viewer" },
      updateUser: { name: "Renamed" },
      createTeam: { name: randomUUID() },
      updateTeam: { description: "Changed" },
      updateCatalogueSettings: { enabled: false },
      signIn: { email: "a@example.test", password: "x" },
      acceptInvitation: { password: "a long enough password" },
      requestPasswordReset: { email: "a@example.test" },
    };
    if (route.operationId === "setLayerThumbnail" || route.operationId === "setMapThumbnail") {
      return { png: true };
    }
    if (route.operationId === "addSpriteIcons") return file("star.svg", SVG);
    if (route.operationId === "uploadFont") {
      return file("a.ttf", new Uint8Array([0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
    }
    const json = bodies[route.operationId];
    return json === undefined ? undefined : { json };
  }

  async function call(route: RouteDoc, person: Person | null): Promise<string> {
    const p = await params(route, person);
    if (route.operationId === "registerLayer") {
      p.table = `t_${randomUUID().slice(0, 8)}`;
      await sql(
        `create table city.${p.table} (id integer primary key, geom geometry(Point, 4326));
         grant select on city.${p.table} to karta_app`,
      );
    }
    const headers = new Headers({ origin: TEST_APP_URL });
    if (person) headers.set("x-test-user", people[person]);
    if (route.operationId === "updateLayerItem" || route.operationId === "deleteLayerItem") {
      const res = await api.app.request(`/api/layers/${p.id}/items/${p.fid}`, {
        headers: { "x-test-user": people.admin },
      });
      headers.set("if-match", `"${((await res.json()) as { item: { etag: string } }).item.etag}"`);
    }
    const sent = await body(route, p);
    if (sent && "json" in sent) headers.set("content-type", "application/json");
    if (sent && "png" in sent) headers.set("content-type", "image/png");
    const path = route.path.replace(/:([A-Za-z0-9_]+)/g, (_, name: string) => {
      if (!p[name]) throw new Error(`${route.operationId}: nothing for :${name}`);
      return p[name];
    });
    const controller = new AbortController();
    const res = await api.app.request(`/api${path}`, {
      method: route.method.toUpperCase(),
      headers,
      signal: controller.signal,
      ...(sent
        ? { body: "json" in sent ? JSON.stringify(sent.json) : "form" in sent ? sent.form : PNG }
        : {}),
    });
    const detail = res.status < 400 ? "" : ((await res.json()) as { error: string }).error;
    if (res.status < 400) await res.body?.cancel();
    controller.abort();
    seen[`${route.operationId} ${person ?? "signed out"}`] = detail;
    return res.status < 400 ? "2xx" : String(res.status);
  }
  /** The error code of each call, for the messages. */
  const seen: Record<string, string> = {};

  for (const route of API_GROUP.routes) {
    const row = EXPECTED[route.operationId];
    const open = PUBLIC[route.operationId];
    it(`${route.method.toUpperCase()} ${route.path}`, async () => {
      if (open !== undefined) {
        for (const person of [null, ...PEOPLE]) {
          const got = await call(route, person);
          expect(got, `${person}`).toBe(open < 400 ? "2xx" : String(open));
        }
        return;
      }
      const got: string[] = [];
      expect(await call(route, null), "signed out").toBe("401");
      for (const person of PEOPLE) got.push(await call(route, person));
      const why = PEOPLE.map((p) => seen[`${route.operationId} ${p}`] || "-").join(" ");
      expect(got.join(" "), why).toBe(row);
    });
  }
});
