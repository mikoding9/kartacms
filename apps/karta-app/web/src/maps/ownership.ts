/** Who owns a map and who may edit it (D-085). */

import type { CurrentUser, KartaMap } from "../api/types.ts";
import { can } from "../auth/can.ts";

type Owned = Pick<KartaMap, "owner"> &
  Partial<Pick<KartaMap, "canEdit" | "visibility" | "activeKeyCount">>;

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
