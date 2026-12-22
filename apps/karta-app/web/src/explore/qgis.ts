/**
 * The "Add to QGIS" steps of a layer page, from the links the API gives.
 *
 * QGIS wants a tile URL template with {z}/{x}/{y} placeholders. The API's
 * `ogc-tiles` link is already one: `…/tiles/WebMercatorQuad/{z}/{y}/{x}` (or
 * `…/map/tiles/…` for a raster), OGC's tileMatrix/tileRow/tileCol order. A
 * tileset link without the placeholders gets them added. Any other shape
 * gives no template, and the steps use the style URL.
 */
import type { CatalogueLayer, LayerLink } from "./api.ts";

export function tileTemplate(links: LayerLink[]): string | null {
  const href = links.find((link) => link.rel === "ogc-tiles")?.href;
  if (!href) return null;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.search || url.hash) return null;
  const path = decodeURI(url.pathname);
  if (/\/tiles\/WebMercatorQuad\/\{z\}\/\{y\}\/\{x\}$/.test(path)) return href;
  if (!/\/tiles\/WebMercatorQuad\/?$/.test(path)) return null;
  return `${href.replace(/\/$/, "")}/{z}/{y}/{x}`;
}

export interface QgisStep {
  text: string;
  /** A URL to copy, shown under the step. */
  copy?: { label: string; value: string };
}

/** The steps, or null when the layer has no link QGIS can use. */
export function qgisSteps(
  layer: Pick<CatalogueLayer, "kind" | "title">,
  links: LayerLink[],
): QgisStep[] | null {
  const style = links.find((link) => link.rel === "style")?.href ?? null;
  const tiles = tileTemplate(links);
  const name = `Enter a name, for example “${layer.title}”.`;
  const finish = "Select OK, then drag the new connection from the Browser panel onto the map.";

  if (layer.kind === "raster" && tiles) {
    return [
      { text: "In the QGIS Browser panel, right-click XYZ Tiles and select New Connection." },
      { text: name },
      { text: "Paste this tile URL into URL:", copy: { label: "tile URL", value: tiles } },
      { text: finish },
    ];
  }
  if (!style && !tiles) return null;
  const steps: QgisStep[] = [
    {
      text: "In the QGIS Browser panel, right-click Vector Tiles and select New Generic Connection.",
    },
    { text: name },
  ];
  if (tiles) {
    steps.push({
      text: "Paste this tile URL into URL:",
      copy: { label: "tile URL", value: tiles },
    });
  }
  if (style) {
    steps.push({
      text: "Paste this style URL into Style URL, so the layer looks as it does here:",
      copy: { label: "style URL", value: style },
    });
  }
  steps.push({ text: finish });
  return steps;
}
