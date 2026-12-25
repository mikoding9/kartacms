import type { Layer } from "../api/types.ts";

/** A remote vector layer's source layers (D-095); undefined for every other layer. */
export function remoteSourceLayers(layer: Layer): string[] | undefined {
  if (layer.sourceType !== "remote" || layer.kind !== "vector") return undefined;
  return layer.remote?.options?.sourceLayers ?? [];
}
