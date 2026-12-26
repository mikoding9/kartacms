/** What the visitor's page needs, taken from the draft (D-203): see PageData. */
import type { PageDesign } from "@karta/job-types/map-page";
import type { Map as MapLibreMap } from "maplibre-gl";
import { useCallback, useMemo, useRef } from "react";
import type { Basemap, Style, StyleLayer } from "../../api/types.ts";
import { fieldViews } from "../../fields/layerFields.ts";
import type { GetImage } from "../../legend/icon.ts";
import type { PageData } from "../../page/context.ts";
import { type AskRows, readRows } from "../../page/data/rows.ts";
import type { ViewerLayer } from "../../viewer/style.ts";
import { SearchBox } from "../../viewer/ViewerTools.tsx";
import type { MapDraft } from "../draft.ts";
import { groupsOf, layersOf } from "../items.ts";
import type { LayerInfo } from "../MapLayersPanel.tsx";
import { draftLegend } from "./draftLegend.ts";

const nothing = () => {};
const NO_CHOICES = {};

const viewsOf = ({ attributes, geometryColumn = null, fields }: LayerInfo) =>
  attributes ? fieldViews({ attributes, geometryColumn, ...(fields && { fields }) }) : [];

function searchesPlaces(map: MapLibreMap | null): boolean {
  // Undefined until the first style is there.
  const metadata = map?.getStyle()?.metadata as Record<string, unknown> | undefined;
  return (metadata?.["karta:search"] as { places?: boolean } | undefined)?.places === true;
}

export function useDraftPage({
  draft,
  design,
  phone,
  infoById,
  stylesById,
  startingStyles,
  basemaps,
  mapId,
  map,
  getImage,
}: {
  draft: MapDraft;
  /** The page to show; null for none. */
  design: PageDesign | null;
  phone: boolean;
  infoById: ReadonlyMap<string, LayerInfo>;
  stylesById: Record<string, Style[]>;
  startingStyles: Record<string, StyleLayer[]>;
  basemaps: Basemap[] | undefined;
  mapId: string;
  map: MapLibreMap | null;
  getImage: GetImage;
}): PageData | null {
  const { items } = draft;
  const layers = useMemo(
    () =>
      layersOf(items).flatMap((layer) => {
        const info = infoById.get(layer.layerId);
        if (!info) return [];
        const entry: ViewerLayer = {
          layerId: layer.layerId,
          slug: info.slug,
          title: info.title,
          styleLayerIds: [],
          visible: layer.visible,
          fields: viewsOf(info),
          popupTitle: null,
          legend: null,
          group: layer.groupId ?? null,
          attachments: null,
          interaction: null,
        };
        const legend = draftLegend(
          layer,
          stylesById[layer.layerId],
          startingStyles[info.slug],
          info,
        );
        return [{ entry, legend }];
      }),
    [items, infoById, stylesById, startingStyles],
  );
  /** As the server will say in `karta:search`. */
  const features = layersOf(items).some(
    ({ layerId }) => (infoById.get(layerId)?.searchAttributes?.length ?? 0) > 0,
  );
  const parts = useMemo(
    () => ({
      layers: layers.map(({ entry }) => entry),
      legends: new Map(layers.map(({ entry, legend }) => [entry.layerId, legend])),
      visible: Object.fromEntries(layers.map(({ entry }) => [entry.layerId, entry.visible])),
    }),
    [layers],
  );
  const groups = useMemo(() => groupsOf(items), [items]);
  const picture = useCallback(
    (name: string) => `/api/maps/${encodeURIComponent(mapId)}/images/${name}`,
    [mapId],
  );
  const latest = useRef(items);
  latest.current = items;
  /** The filters of the draft's layers: a change of one asks again. */
  const filters = JSON.stringify(layersOf(items).map(({ layerId, filter }) => [layerId, filter]));
  const ask = useMemo<AskRows>(() => {
    void filters;
    const url = `/api/maps/${encodeURIComponent(mapId)}/block-data`;
    return async (block, { bbox }, signal) => {
      const filter = layersOf(latest.current).find((l) => l.layerId === block.layer)?.filter;
      return readRows(
        await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ block, filter: filter ?? null, ...(bbox && { bbox }) }),
          signal,
        }),
      );
    };
  }, [mapId, filters]);
  if (!design) return null;

  // Whether places can be searched is the server's: the saved map's style says it.
  const places = searchesPlaces(map);
  const own = draft.noBasemap
    ? undefined
    : (basemaps?.find((item) => item.id === draft.basemapId) ??
      basemaps?.find((item) => item.isDefault));
  const offered = new Set(
    design.panels.flatMap((panel) =>
      panel.blocks.flatMap((block) => (block.type === "basemaps" ? block.basemaps : [])),
    ),
  );
  return {
    rows: { ask, choices: NO_CHOICES, onChoose: nothing },
    ...parts,
    groups,
    design,
    screen: { phone, embed: false },
    title: draft.title.trim() || "Untitled map",
    description: draft.description.trim() || null,
    getImage,
    onToggle: nothing,
    search: !(features || places)
      ? null
      : (placeholder) => (
          <SearchBox
            meta={{ search: { features, places }, mapSlug: null, layers: [] }}
            placeholder={placeholder}
            getToken={nothing as () => undefined}
            fetchImpl={fetch}
            onPick={nothing}
          />
        ),
    basemaps: [
      ...(own ? [own] : []),
      ...(basemaps ?? []).filter((item) => offered.has(item.id) && item !== own),
    ],
    basemap: own?.id ?? null,
    onBasemap: nothing,
    picture,
    map,
    onFit: nothing,
    onView: nothing,
    view: null,
    measure: null,
    onMeasure: nothing,
    onDownload: nothing,
    downloading: false,
    onNotice: nothing,
  };
}
