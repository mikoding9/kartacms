import type { Layer } from "../api/types.ts";
import type { SelectOption } from "../ui/index.tsx";
import type { LayersById } from "./draft.ts";
import { HIDDEN_LAYER } from "./words.ts";

/** The layers to choose from. The chosen one stays in the list when it can't be used any more. */
export function layerOptions(
  layers: readonly Layer[],
  chosen: string,
  byId: LayersById,
): SelectOption[] {
  const seen = new Map<string, number>();
  for (const layer of layers) seen.set(layer.title, (seen.get(layer.title) ?? 0) + 1);
  // Said only where both kinds are in one list.
  const mixed = new Set(layers.map((layer) => layer.kind)).size > 1;
  const options = layers.map((layer) => {
    const notes = [
      ...((seen.get(layer.title) ?? 0) > 1 ? [layer.slug] : []),
      ...(mixed && layer.kind === "raster" ? ["raster"] : []),
    ];
    return {
      value: layer.id,
      label: notes.length > 0 ? `${layer.title} (${notes.join(", ")})` : layer.title,
    };
  });
  return chosen && !byId.has(chosen)
    ? [{ value: chosen, label: HIDDEN_LAYER.replace(/^a/, "A"), disabled: true }, ...options]
    : options;
}
