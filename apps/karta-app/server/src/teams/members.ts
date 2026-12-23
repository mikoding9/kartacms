/**
 * Who is in which team (D-165). Every change of a person's teams runs with the
 * person's row locked, so two at once cannot pass the limit together, and
 * notifies the catalog: personal keys carry their user's teams (D-166).
 */
import { and, eq, inArray } from "drizzle-orm";
import { MAX_TEAMS_PER_USER } from "../auth/roles.js";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { ApiError } from "../errors.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const tooManyTeams = () =>
  new ApiError(422, "too_many_teams", `One person can be in at most ${MAX_TEAMS_PER_USER} teams.`);

/** The ids of the teams a person is in. */
export async function teamIdsOf(tx: Tx, userId: string): Promise<Set<string>> {
  const rows = await tx
    .select({ id: schema.teamMembers.teamId })
    .from(schema.teamMembers)
    .where(eq(schema.teamMembers.userId, userId));
  return new Set(rows.map((r) => r.id));
}

/**
 * Makes these the person's teams, whatever they were. Call it with the
 * person's row locked. 422 too_many_teams over the limit, 422 team_not_found
 * for an id that names no team.
 */
export async function replaceTeams(
  tx: Tx,
  userId: string,
  teamIds: readonly string[],
  addedBy: string | null,
): Promise<{ added: string[]; removed: string[] }> {
  const wanted = new Set(teamIds.map((id) => id.toLowerCase()));
  if (wanted.size > MAX_TEAMS_PER_USER) throw tooManyTeams();
  const unknown = [...wanted].find((id) => !UUID.test(id));
  // Locked, so none can be deleted before the memberships are stored.
  const found =
    unknown === undefined && wanted.size > 0
      ? await tx
          .select({ id: schema.teams.id })
          .from(schema.teams)
          .where(inArray(schema.teams.id, [...wanted]))
          .for("key share")
      : [];
  const known = new Set(found.map((t) => t.id));
  const missing = unknown ?? [...wanted].find((id) => !known.has(id));
  if (missing !== undefined) {
    throw new ApiError(422, "team_not_found", `No team with id ${missing}.`);
  }
  const current = await teamIdsOf(tx, userId);
  const added = [...wanted].filter((id) => !current.has(id));
  const removed = [...current].filter((id) => !wanted.has(id));
  await removeFrom(tx, userId, removed);
  await addTo(tx, userId, added, addedBy);
  return { added, removed };
}

export async function removeFrom(tx: Tx, userId: string, teamIds: readonly string[]) {
  if (teamIds.length === 0) return;
  await tx
    .delete(schema.teamMembers)
    .where(
      and(eq(schema.teamMembers.userId, userId), inArray(schema.teamMembers.teamId, [...teamIds])),
    );
}

export async function addTo(
  tx: Tx,
  userId: string,
  teamIds: readonly string[],
  addedBy: string | null,
) {
  if (teamIds.length === 0) return;
  await tx
    .insert(schema.teamMembers)
    .values(teamIds.map((teamId) => ({ teamId, userId, addedBy })));
}
