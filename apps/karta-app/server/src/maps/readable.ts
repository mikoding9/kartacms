import type { CurrentUser } from "../auth/guard.js";
import type { CatalogSnapshot } from "../catalog/cache.js";
import { layerAccess } from "../tiles/access.js";
import type { TileCaller } from "../tiles/types.js";

/** Of the given layers, those the user's role cannot read. */
export type UnreadableLayers = (
  user: CurrentUser,
  layerIds: readonly string[],
) => Promise<string[]>;

/**
 * What a non-admin may put in their own map (D-085): the layers their role
 * reads, judged as the tile path judges a token for that role. A layer the
 * catalog does not hold yet counts as unreadable. Without a catalog, none is
 * readable (fail closed).
 */
export function unreadableLayers(
  catalog: { current(): Promise<CatalogSnapshot> } | undefined,
  now: () => Date = () => new Date(),
): UnreadableLayers {
  return async (user, layerIds) => {
    if (!catalog) return [...layerIds];
    const snapshot = await catalog.current();
    const caller: TileCaller = {
      kind: "token",
      claims: { sub: user.id, role: user.roleId, admin: user.isAdmin },
      expiresAt: new Date(now().getTime() + 60_000),
    };
    return layerIds.filter((id) => {
      const layer = snapshot.layersById.get(id);
      return layer === undefined || !layerAccess(caller, layer, undefined, snapshot).read;
    });
  };
}

/**
 * Of the given layers, those a role cannot read, judged as the tile path
 * judges a token for that role (D-133): the check for an owner's share.
 * Without a catalog, none is readable (fail closed).
 */
export function roleUnreadableLayers(
  catalog: { current(): Promise<CatalogSnapshot> } | undefined,
  now: () => Date = () => new Date(),
): (roleId: string, layerIds: readonly string[]) => Promise<string[]> {
  return async (roleId, layerIds) => {
    if (!catalog) return [...layerIds];
    const snapshot = await catalog.current();
    const caller: TileCaller = {
      kind: "token",
      claims: { sub: "", role: roleId, admin: false },
      expiresAt: new Date(now().getTime() + 60_000),
    };
    return layerIds.filter((id) => {
      const layer = snapshot.layersById.get(id);
      return layer === undefined || !layerAccess(caller, layer, undefined, snapshot).read;
    });
  };
}
