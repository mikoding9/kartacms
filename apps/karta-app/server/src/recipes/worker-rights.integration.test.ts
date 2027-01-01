/**
 * The worker asks once more whether a recipe's owner may use its layers, through
 * karta.recipe_may_use (migration 0069): it can't read accounts. That must be the answer of
 * readSources in rights.ts, for everyone and every way to a layer (D-253).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "../db/client.js";
import { setupDatabase } from "../db/setup.js";
import { addUploadLayer, givePermission } from "../testing/api.js";
import { addPerson, addTeam } from "../testing/people.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { judge } from "./rights.js";

const RULE = { attr: "region", op: "eq", value: "West" };

describe.skipIf(!adminUrl)("karta.recipe_may_use (integration, D-253)", () => {
  let testDb: TestDatabase;
  let db: Db;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
    db = createDb(testDb.urlFor("karta_app"), "10s");
  });
  afterAll(async () => {
    await db?.$client.end();
    await testDb?.drop();
  });

  const mayUse = async (person: string, layer: string): Promise<boolean> =>
    (
      await testDb.query("karta_worker", "select karta.recipe_may_use($1, $2) as may", [
        person,
        layer,
      ])
    ).rows[0].may;

  it("answers as the server does", async () => {
    const one = await addTeam(testDb, "One");
    const two = await addTeam(testDb, "Two");
    const people = {
      admin: await addPerson(testDb, "Ada", "admin"),
      publisher: await addPerson(testDb, "Pia", "publisher", [one]),
      editor: await addPerson(testDb, "Ed", "editor", [one, two]),
      viewer: await addPerson(testDb, "Vic", "viewer", [two]),
      alone: await addPerson(testDb, "Otto", "publisher"),
    };
    const layer = async (
      ...given: [typeof one, Parameters<typeof givePermission>[3], unknown?][]
    ): Promise<string> => {
      const { id } = await addUploadLayer(testDb);
      for (const [team, actions, rule] of given) {
        await givePermission(testDb, team.id, id, actions, rule);
      }
      return id;
    };
    const layers: Record<string, string> = {
      nobody: await layer(),
      read: await layer([one, ["read"]]),
      export: await layer([one, ["read", "export"]]),
      all: await layer([one, ["read", "export", "write", "manage"]]),
      "read in one, export in the other": await layer([one, ["read"]], [two, ["read", "export"]]),
      public: await layer(),
    };
    await testDb.query("superuser", "update karta.layers set visibility = 'public' where id = $1", [
      layers.public,
    ]);
    const seen: Record<string, string[]> = {};
    for (const [who, person] of Object.entries(people)) {
      seen[who] = [];
      for (const [what, id] of Object.entries(layers)) {
        const user = { id: person.id, isAdmin: who === "admin" };
        const { stop } = await judge(db, user, { version: 1, source: id, steps: [] });
        expect(await mayUse(person.id, id), `${who}, ${what}`).toBe(stop === null);
        if (stop === null) seen[who].push(what);
      }
    }
    expect(seen).toEqual({
      admin: Object.keys(layers),
      publisher: ["export", "all", "public"],
      editor: ["export", "all", "read in one, export in the other", "public"],
      viewer: ["read in one, export in the other", "public"],
      alone: ["public"],
    });

    // A team that sees only some of the features opens nothing, even without the check for
    // row rules that comes before this one.
    const ruled = await layer([one, ["read", "export"], RULE]);
    expect(await mayUse(people.publisher.id, ruled)).toBe(false);
    // Nobody who can't sign in, admins included.
    await testDb.query("superuser", "update karta.users set status = 'disabled'");
    for (const person of Object.values(people)) {
      expect(await mayUse(person.id, layers.public ?? "")).toBe(false);
    }
    expect(await mayUse(crypto.randomUUID(), layers.public ?? "")).toBe(false);
  });

  it("is for the worker only", async () => {
    const ask = "select karta.recipe_may_use(gen_random_uuid(), gen_random_uuid())";
    await expect(testDb.query("karta_app", ask)).rejects.toThrow(/permission denied/);
    await expect(testDb.query("karta_worker", "select 1 from karta.users")).rejects.toThrow(
      /permission denied/,
    );
  });
});
