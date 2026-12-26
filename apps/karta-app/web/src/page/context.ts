/**
 * What the blocks of a map's page need (D-203). The visitor's page gives them the
 * drawn map and its style; the editor its draft. The blocks don't know which.
 */
import type { PageDesign, PageScreen } from "@karta/job-types/map-page";
import type { Map as MapLibreMap } from "maplibre-gl";
import { createContext, type ReactNode, useContext } from "react";
import type { GetImage } from "../legend/icon.ts";
import type { Legend } from "../legend/types.ts";
import type { MeasureMode } from "../viewer/measure.ts";
import type { ViewerGroup, ViewerLayer } from "../viewer/style.ts";
import type { PageRows } from "./data/rows.ts";

export interface PageData {
  design: PageDesign;
  screen: PageScreen;
  /** For numbers, charts and filters (D-211). */
  rows: PageRows;
  title: string;
  description: string | null;
  /** Bottom first, as the style has them. */
  layers: readonly ViewerLayer[];
  groups: readonly ViewerGroup[];
  legends: ReadonlyMap<string, Legend | null>;
  getImage: GetImage;
  visible: Record<string, boolean>;
  onToggle: (layers: readonly ViewerLayer[], visible: boolean) => void;
  /** The search box; null where the map offers no search. */
  search: ((placeholder: string | undefined) => ReactNode) | null;
  /** To choose from, the map's own first, and the one drawn; empty for no choice. */
  basemaps: readonly { id: string; name: string }[];
  basemap: string | null;
  onBasemap: (id: string) => void;
  /** Where a picture is; a promise when it has to be fetched with credentials. */
  picture: (name: string) => string | Promise<string>;
  map: MapLibreMap | null;
  /** To the opening view; null when there is none. */
  onFit: (() => void) | null;
  /** To one of the saved views (D-206), by its id. */
  onView: (id: string) => void;
  /** The one the visitor went to last, while the map still is as it left it. */
  view: string | null;
  measure: MeasureMode | null;
  onMeasure: (mode: MeasureMode | null) => void;
  onDownload: (withLegend: boolean) => void;
  downloading: boolean;
  /** Something went wrong that the visitor should know of. */
  onNotice: (text: string) => void;
}

export const PageContext = createContext<PageData | null>(null);

export function usePage(): PageData {
  const page = useContext(PageContext);
  if (!page) throw new Error("No PageContext.");
  return page;
}
