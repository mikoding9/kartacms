/**
 * What the signed-in user may do (D-165). Every check in the panel asks for an
 * ability from /api/me, never for a role's name.
 */
import type { Ability, CurrentUser } from "../api/types.ts";

export function can(
  user: Pick<CurrentUser, "abilities"> | null | undefined,
  ability: Ability,
): boolean {
  return user?.abilities.includes(ability) ?? false;
}

/** May add data now: what a publisher adds belongs to a team, so they need one (D-169). */
export const canAddData = (user: Pick<CurrentUser, "abilities" | "teams">): boolean =>
  can(user, "administer") || (can(user, "manage_layers") && user.teams.length > 0);

/** For a publisher in no team, where others are asked to add data. */
export const NEEDS_TEAM = "Once an admin adds you to a team, you can upload files here.";
