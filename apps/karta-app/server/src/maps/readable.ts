import type { CurrentUser } from "../auth/guard.js";
import type { CatalogSnapshot } from "../catalog/cache.js";
import { layerAccess } from "../tiles/access.js";
import type { TileCaller } from "../tiles/types.js";
import type { MapActor } from "./service.js";

/** Of the given layers, those none of the user's teams reads. */
export type UnreadableLayers = (
  user: CurrentUser,
  layerIds: readonly string[],
) => Promise<string[]>;

/** The person as the map services take them: the owner rules (D-085), and their API key (D-172). */
export const mapActor = (user: CurrentUser, unreadable: UnreadableLayers): MapActor => ({
  id: user.id,
  isAdmin: user.isAdmin,
  teamIds: user.teams.map((t) => t.id),
  unreadable: (ids) => unreadable(user, ids),
  key: user.key,
});

/**
 * What a non-admin may put in their own map (D-085): the layers their
 * teams read, judged as the tile path judges their token. A layer the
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
      claims: { sub: user.id, teams: user.teams.map((t) => t.id), admin: user.isAdmin },
      expiresAt: new Date(now().getTime() + 60_000),
    };
    return layerIds.filter((id) => {
      const layer = snapshot.layersById.get(id);
      return layer === undefined || !layerAccess(caller, layer, undefined, snapshot).read;
    });
  };
}

/**
 * Of the given layers, those a team cannot read, judged as the tile path
 * judges a token for that team alone (D-133): the check for an owner's share.
 * Without a catalog, none is readable (fail closed).
 */
export function teamUnreadableLayers(
  catalog: { current(): Promise<CatalogSnapshot> } | undefined,
  now: () => Date = () => new Date(),
): (teamId: string, layerIds: readonly string[]) => Promise<string[]> {
  return async (teamId, layerIds) => {
    if (!catalog) return [...layerIds];
    const snapshot = await catalog.current();
    const caller: TileCaller = {
      kind: "token",
      claims: { sub: "", teams: [teamId], admin: false },
      expiresAt: new Date(now().getTime() + 60_000),
    };
    return layerIds.filter((id) => {
      const layer = snapshot.layersById.get(id);
      return layer === undefined || !layerAccess(caller, layer, undefined, snapshot).read;
    });
  };
}
