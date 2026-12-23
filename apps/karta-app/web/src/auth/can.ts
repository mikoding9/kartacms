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
