/** Which attachments a popup asks for (D-186): what a style says of a layer's, and the feature's id. */

/** A layer's `attachments` in a style's `karta:layers`; absent where the caller gets none. */
export interface AttachmentHint {
  /** Which data the tiles show: after a replace the same id is another feature. */
  data: string;
  /** The property with the feature's id; null: the tile feature's own id. */
  idAttribute: string | null;
}

/** The hint, or null for none and for a shape this page doesn't know. */
export function readAttachmentHint(value: unknown): AttachmentHint | null {
  if (typeof value !== "object" || value === null) return null;
  const { data, idAttribute = null } = value as Record<string, unknown>;
  if (typeof data !== "string" || data === "") return null;
  if (idAttribute !== null && typeof idAttribute !== "string") return null;
  return { data, idAttribute };
}

/** An id to ask with, or null: MapLibre rounds integers over 2^53, and "." or ".." would change the path. */
export function hitId(id: unknown): string | null {
  if (typeof id === "number") return Number.isSafeInteger(id) ? String(id) : null;
  return typeof id === "string" && !/^\.{0,2}$/.test(id) ? id : null;
}

/** The id of a feature on the map, as the layer's hint says where it is. */
export function featureId(
  hint: AttachmentHint | null | undefined,
  feature: { id?: unknown; properties: unknown },
): string | null {
  if (!hint) return null;
  if (hint.idAttribute === null) return hitId(feature.id);
  const properties = feature.properties;
  if (typeof properties !== "object" || properties === null) return null;
  if (!Object.hasOwn(properties, hint.idAttribute)) return null;
  return hitId((properties as Record<string, unknown>)[hint.idAttribute]);
}

/** `layer` is the layer's own path, under /api or /pub. */
export const attachmentsPath = (layer: string, id: string, hint: AttachmentHint) =>
  `${layer}/items/${encodeURIComponent(id)}/attachments?data=${encodeURIComponent(hint.data)}`;
