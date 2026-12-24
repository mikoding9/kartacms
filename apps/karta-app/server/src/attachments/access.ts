import type { CachedLayer, CachedMap } from "../catalog/cache.js";
import { featureIdInfo } from "../data/query.js";
import { type AccessCatalog, type LayerAccess, layerAccess } from "../tiles/access.js";
import { featureIdColumn } from "../tiles/live.js";
import type { TileCaller } from "../tiles/types.js";
import { dataToken, layerData } from "./data.js";

/** A signed-in person, or their own key: not a visitor, nor whoever holds a map's key or link. */
function isPerson(who: TileCaller): boolean {
  if (who.kind === "token") return who.claims.map === undefined;
  return (
    who.kind === "key" &&
    who.key.kind === "personal" &&
    who.key.userId !== null &&
    who.key.userActive
  );
}

/**
 * Of which features the caller sees the attachments (D-186): those they read,
 * through `via` too. Where attachments are private only a person does, and only
 * by their own right on the layer, not by a map's.
 */
export function attachmentAccess(
  who: TileCaller,
  layer: CachedLayer,
  via: CachedMap | undefined,
  snapshot: AccessCatalog,
): LayerAccess {
  if (!layer.attachmentsEnabled) return { read: false };
  if (!layer.attachmentsPrivate) return layerAccess(who, layer, via, snapshot);
  return isPerson(who) ? layerAccess(who, layer, undefined, snapshot) : { read: false };
}

/**
 * What a style says of a layer's attachments: the fingerprint of the data its
 * tiles show, and where a tile's feature has its id. Undefined when it isn't
 * known which data that is: a build from before builds said it.
 */
export function attachmentHint(
  layer: CachedLayer,
): { data: string; idAttribute: string | null } | undefined {
  const sourceTable =
    layer.mode === "published" ? (layer.build?.sourceTable ?? null) : layer.sourceTable;
  const id = featureIdInfo(layer);
  const data = layerData({ ...layer, sourceTable });
  if (!id || !data) return undefined;
  return {
    data: dataToken(data),
    // An integer primary key is the tile feature's own id; any other is a property.
    idAttribute: featureIdColumn(layer) === id.column ? null : id.column,
  };
}

/** Whether what a style says of the layer's attachments depends on who asks. */
export const attachmentsVary = (layer: CachedLayer): boolean =>
  layer.attachmentsEnabled && layer.attachmentsPrivate;
