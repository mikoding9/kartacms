/**
 * Loads the styles of the map's layers for the canvas, whichever drawer is open.
 * The Layers drawer asks for the same addresses, so nothing is fetched twice.
 */
import { useEffect } from "react";
import useSWR from "swr";
import type { ApiError } from "../../api/client.ts";
import type { Style } from "../../api/types.ts";

type OnStyles = (layerId: string, styles: Style[]) => void;

export const layerStylesKey = (layerId: string) => `/api/layers/${layerId}/styles`;

export function LayerStyles({
  layerIds,
  onStyles,
}: {
  layerIds: readonly string[];
  /** Gets [] for a layer whose styles could not be loaded. */
  onStyles: OnStyles;
}) {
  return layerIds.map((layerId) => (
    <OneLayer key={layerId} layerId={layerId} onStyles={onStyles} />
  ));
}

function OneLayer({ layerId, onStyles }: { layerId: string; onStyles: OnStyles }) {
  const { data, error } = useSWR<{ styles: Style[] }, ApiError>(layerStylesKey(layerId));
  const styles = data?.styles;
  useEffect(() => {
    if (styles) onStyles(layerId, styles);
    else if (error) onStyles(layerId, []);
  }, [styles, error, layerId, onStyles]);
  return null;
}
