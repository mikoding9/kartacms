/** Names of a map's layers. The title is null for one the map's owner can't read any more (D-170). */

export const UNSEEN_LAYER = "a layer you can't see";

const plural = (count: number) => (count === 1 ? UNSEEN_LAYER : `${count} layers you can't see`);

/** “Roads”, “Lakes” and a layer you can't see. */
export function layerNames(layers: readonly { title: string | null }[]): string {
  const names = layers.flatMap((layer) => (layer.title === null ? [] : [`“${layer.title}”`]));
  const unseen = layers.length - names.length;
  if (unseen === 0) return names.join(", ");
  return names.length === 0 ? plural(unseen) : `${names.join(", ")} and ${plural(unseen)}`;
}
