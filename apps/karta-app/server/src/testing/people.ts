/**
 * For integration tests: teams and people (D-165), written straight to the
 * database, and given back as the session resolver would.
 */
import type { CurrentUser } from "../auth/guard.js";
import { can, type UserRole } from "../auth/roles.js";
import type { TestDatabase } from "./pg.js";

export interface TestTeam {
  id: string;
  name: string;
}

export async function addTeam(testDb: TestDatabase, name: string): Promise<TestTeam> {
  const { rows } = await testDb.query(
    "superuser",
    "insert into karta.teams (name) values ($1) returning id",
    [name],
  );
  return { id: rows[0].id, name };
}

/** A person named e.g. "Ada", with the address ada@example.test, in these teams. */
export async function addPerson(
  testDb: TestDatabase,
  name: string,
  role: UserRole,
  teams: TestTeam[] = [],
): Promise<CurrentUser> {
  const email = `${name.toLowerCase()}@example.test`;
  const { rows } = await testDb.query(
    "superuser",
    "insert into karta.users (name, email, role) values ($1, $2, $3) returning id",
    [name, email, role],
  );
  const { id } = rows[0];
  for (const team of teams) {
    await testDb.query(
      "superuser",
      "insert into karta.team_members (team_id, user_id) values ($1, $2)",
      [team.id, id],
    );
  }
  return { id, email, name, role, isAdmin: can({ role }, "administer"), teams };
}
