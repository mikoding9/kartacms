import type { MapLayerInput, Style, StyleLayer } from "../../api/types.ts";
import { fieldViews } from "../../fields/layerFields.ts";
import { deriveLegend, readLegendSettings } from "../../legend/derive.ts";
import type { Legend } from "../../legend/types.ts";
import { LEGEND_KEY } from "../../styles/legendSettings.ts";
import type { LayerInfo } from "../MapLayersPanel.tsx";
import { chooseStyle } from "../overlay.ts";

/** A layer's legend as the draft draws it; null for none, or while its style isn't known. */
export function draftLegend(
  layer: Pick<MapLayerInput, "styleId" | "style" | "opacity">,
  styles: Style[] | undefined,
  startingStyle: StyleLayer[] | undefined,
  info: LayerInfo | undefined,
): Legend | null {
  const spec = layer.style ?? chooseStyle(styles ?? [], layer.styleId)?.spec;
  const layers = spec?.layers ?? startingStyle;
  if (!layers) return null;
  const { attributes, geometryColumn = null, fields } = info ?? {};
  return deriveLegend({
    layers,
    settings: readLegendSettings(spec?.metadata?.[LEGEND_KEY]),
    fields: attributes ? fieldViews({ attributes, geometryColumn, ...(fields && { fields }) }) : [],
    opacity: layer.opacity,
    valueStep: info?.build?.encoding?.scale,
  });
}
