import { sql } from "drizzle-orm";
import * as schema from "../db/schema.js";

/** A team as a user carries it. */
export interface UserTeam {
  id: string;
  name: string;
}

/**
 * The id of the outer user in a query over `karta.users`, for a subquery.
 * Written out because drizzle drops the table from a column in a one-table
 * select, and in the subquery a bare `id` would be another table's.
 */
export const OUTER_USER_ID = sql.raw('"karta"."users"."id"');

/**
 * The teams of each row of a query over `karta.users`, by name (D-165), as one
 * column, so a session needs no query of its own for them.
 */
export const teamsOfUser = sql<UserTeam[]>`coalesce((
  select jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name) order by lower(t.name), t.id)
  from ${schema.teamMembers} m join ${schema.teams} t on t.id = m.team_id
  where m.user_id = ${OUTER_USER_ID}
), '[]'::jsonb)`.as("teams");
