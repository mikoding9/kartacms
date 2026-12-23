/** Who owns a map and who may edit it (D-085). */

import type { CurrentUser, KartaMap } from "../api/types.ts";
import { can } from "../auth/can.ts";

type Owned = Pick<KartaMap, "owner"> &
  Partial<Pick<KartaMap, "canEdit" | "visibility" | "activeKeyCount" | "teams">>;

/** The owner's id and name; null once the owner was deleted (D-111: only `owner`). */
export const mapOwnerId = (map: Owned): string | null => map.owner?.id ?? null;

export const mapOwnerName = (map: Owned): string | null => map.owner?.name ?? null;

/**
 * The server's `canEdit`; without it, admins edit every map, and others their own
 * private map that has no active map key (D-085, D-113).
 */
export function canEditMap(map: Owned, user: Pick<CurrentUser, "id" | "abilities">): boolean {
  return (
    map.canEdit ??
    (can(user, "administer") ||
      (mapOwnerId(map) === user.id &&
        map.visibility !== "public" &&
        (map.activeKeyCount ?? 0) === 0))
  );
}

/** Whether an active map key or an admin's share leaves the map to admins (D-113, D-133). */
export const isHeldByAdmins = (map: Owned): boolean =>
  (map.activeKeyCount ?? 0) > 0 || (map.teams ?? []).some((team) => team.grants);

/**
 * Whether the user may make the map private, or delete it (D-170): an admin, or
 * its owner unless admins hold it, whatever became of its layers since.
 */
export const canWithdrawMap = (map: Owned, user: Pick<CurrentUser, "id" | "abilities">): boolean =>
  can(user, "administer") || (mapOwnerId(map) === user.id && !isHeldByAdmins(map));

/** Why the owner can't change their own map; null for a private map nothing holds. */
export function lockedReason(map: Owned): string | null {
  const reasons: string[] = [];
  if ((map.activeKeyCount ?? 0) > 0) reasons.push("has an active map key");
  if ((map.teams ?? []).some((team) => team.grants))
    reasons.push("is shared with a team by an admin");
  if (reasons.length === 0 && map.visibility === "public") {
    reasons.push("is public with a layer you can't make public");
  }
  return reasons.length > 0 ? reasons.join(" and ") : null;
}
