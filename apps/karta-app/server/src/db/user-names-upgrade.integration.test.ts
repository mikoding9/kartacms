/** Names that are longer than Karta takes, from before the database had a limit (D-223). */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateTo } from "../testing/migrations.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "../testing/pg.js";
import { setupDatabase } from "./setup.js";

describe.skipIf(!adminUrl)("the limit on people's names (integration)", () => {
  let testDb: TestDatabase;
  const add = (name: string, email: string) =>
    testDb.query(
      "karta_app",
      "insert into karta.users (name, email, role) values ($1, $2, 'viewer')",
      [name, email],
    );

  beforeAll(async () => {
    testDb = await createTestDatabase();
    // As 0062 left it.
    await migrateTo(testDb, 63);
    await add("é".repeat(300_000), "long@example.test");
    await add("é".repeat(100), "fits@example.test");
    await setupDatabase({
      migrationDatabaseUrl: testDb.urlFor("karta_owner"),
      dataSchema: "karta_data",
    });
  });
  afterAll(async () => {
    await testDb?.drop();
  });

  it("shortens a longer name, whose person can still be changed", async () => {
    const { rows } = await testDb.query(
      "karta_app",
      "update karta.users set status = 'disabled' returning email, name",
    );
    expect(rows.map((r) => [r.email, r.name]).sort()).toEqual([
      ["fits@example.test", "é".repeat(100)],
      ["long@example.test", "é".repeat(100)],
    ]);
  });

  it("takes no longer one, whoever writes it", async () => {
    await expect(add("x".repeat(101), "new@example.test")).rejects.toThrow("users_name_length");
  });
});
