/**
 * Loads the styles of the map's layers for the canvas and the Layers drawer:
 * one request for all of them, with the list of layers (D-226), not one for each.
 */
import { useEffect } from "react";
import useSWR from "swr";
import type { ApiError } from "../../api/client.ts";
import type { Layer, Style } from "../../api/types.ts";

type OnStyles = (layerId: string, styles: Style[]) => void;

/** The most ids one request takes: the most layers a map has. */
export const MAX_IDS = 100;

/** A layer whose styles could not be loaded, or that the answer left out. */
const NONE: Style[] = [];

/** The same address for the same layers, in whatever order the map has them. */
export const layerStylesKey = (layerIds: readonly string[]) =>
  `/api/layers?id=${[...layerIds].sort().join(",")}&include=styles`;

export function LayerStyles({
  layerIds,
  onStyles,
}: {
  layerIds: readonly string[];
  /** Gets [] for a layer whose styles could not be loaded. */
  onStyles: OnStyles;
}) {
  const sorted = [...new Set(layerIds)].sort();
  const parts: string[][] = [];
  for (let at = 0; at < sorted.length; at += MAX_IDS) parts.push(sorted.slice(at, at + MAX_IDS));
  return parts.map((part, index) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: the parts have no state of their own.
    <SomeLayers key={index} layerIds={part} onStyles={onStyles} />
  ));
}

function SomeLayers({ layerIds, onStyles }: { layerIds: string[]; onStyles: OnStyles }) {
  const key = layerStylesKey(layerIds);
  const { data, error } = useSWR<{ layers: (Layer & { styles?: Style[] })[] }, ApiError>(key);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key says which layers.
  useEffect(() => {
    if (!data && !error) return;
    const found = new Map(data?.layers.map((layer) => [layer.id, layer.styles ?? NONE]));
    // One that is not in the answer is a layer the person reads no longer.
    for (const layerId of layerIds) onStyles(layerId, found.get(layerId) ?? NONE);
  }, [data, error, key, onStyles]);
  return null;
}
