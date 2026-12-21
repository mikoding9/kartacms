/** Who owns a map and who may edit it (D-085). */
import type { CurrentUser, KartaMap } from "../api/types.ts";

type Owned = Pick<KartaMap, "owner"> & Partial<Pick<KartaMap, "canEdit">>;

/** The owner's id and name; null once the owner was deleted (D-111: only `owner`). */
export const mapOwnerId = (map: Owned): string | null => map.owner?.id ?? null;

export const mapOwnerName = (map: Owned): string | null => map.owner?.name ?? null;

/** The server's `canEdit`; without it, admins edit every map and others their own. */
export function canEditMap(map: Owned, user: Pick<CurrentUser, "id" | "isAdmin">): boolean {
  return map.canEdit ?? (user.isAdmin || mapOwnerId(map) === user.id);
}
