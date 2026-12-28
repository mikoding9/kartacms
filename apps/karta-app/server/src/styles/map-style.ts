/**
 * The assembled style of a map, for everyone who draws one on the server: /pub
 * for visitors, and /api for the preview of a draft (D-207). There is one, so
 * that a draft looks as the map will once it is saved.
 */
import { dataBlocks, designForReader, filterTargets } from "@karta/job-types/map-data";
import type { LayerInteraction, MapDesign } from "@karta/job-types/map-design";
import { HIDE_ALL } from "@karta/job-types/map-filter";
import type { StyleSpecification } from "@maplibre/maplibre-gl-style-spec";
import type { z } from "zod";
import { attachmentAccess, attachmentHint } from "../attachments/access.js";
import type { CachedLayer, CachedMap, CachedMapLayer, CatalogSnapshot } from "../catalog/cache.js";
import { isSearchable } from "../data/search.js";
import { groupsInUse } from "../maps/arrange.js";
import { metadataView } from "../ogc/tileset.js";
import { fieldViews, popupTitleOf } from "../registry/fields.js";
import { type LayerStyleSpec, startingStyleFor } from "../registry/starting-styles.js";
import type { LayerEntrySchema } from "../routes/pub.js";
import { BUILD_PARAM, layerAccess, mapHasLayer } from "../tiles/access.js";
import type { TileCaller } from "../tiles/types.js";
import { assembleStyle, ourLayerId } from "./assemble.js";
import { styleAssets } from "./assets.js";
import { legendOf } from "./legend.js";
import { rasterSource, rasterTilesUrl } from "./raster.js";
import { isRemote, proxyTilesUrl, remoteSource } from "./remote.js";
import type { Basemap, BasemapStyleCache, BaseStyle, StyledLayer } from "./types.js";

export interface MapStyleDeps {
  basemapStyles: BasemapStyleCache;
  /** Public URL of /ogc, where the tiles are. */
  ogcBaseUrl: string;
  /** Public URL of /pub, without a trailing slash. */
  pubBaseUrl: string;
  bundledFonts: readonly string[];
  /** Features may have photos and PDFs (D-186). */
  attachments: boolean;
  /** Whether the viewer's search finds features (D-134) and places (D-135). */
  featureSearch: boolean;
  placeSearch: boolean;
  /** Said on public maps whose owner has a personal team (D-208). */
  personalMapNote?: string | undefined;
}

export interface MapStyleInput {
  who: TileCaller;
  /** The map as it is to be drawn. */
  map: CachedMap;
  /**
   * The saved map, when `map` is a draft of it: what the caller may read is
   * decided by this one, and searches and photos go through it.
   */
  saved?: CachedMap | undefined;
  snapshot: CatalogSnapshot;
  basemap: Basemap | undefined;
  /** Where the pictures of its design are, with a trailing slash. */
  images?: string | undefined;
  /** What every tile URL carries: the map's slug, and credentials from the query string. */
  query: string;
  /** Leaves the basemap and the scene as they come, for the editor to change (D-205). */
  plain?: boolean | undefined;
}

/**
 * A map layer's style: the map's own (D-205), else the chosen one, else the layer's default, else the
 * starting style for its geometry type (a style missing from the cache, as
 * the layer preview does).
 */
function layerSpec(
  snapshot: CatalogSnapshot,
  layer: CachedLayer,
  { styleId, style }: Pick<CachedMapLayer, "styleId" | "style">,
): LayerStyleSpec {
  if (style) return style;
  const chosen =
    styleId !== null
      ? snapshot.stylesByLayer.get(layer.id)?.find((s) => s.id === styleId)?.spec
      : undefined;
  return chosen ?? snapshot.defaultStyles.get(layer.id) ?? startingStyleFor(layer);
}

/** A layer's entry in `karta:layers`; `legend` is that of the style drawn (D-161). */
export function layerEntry(
  { layer, spec, visible = true, opacity = 1, filter }: StyledLayer,
  searchable: boolean,
  group: string | null = null,
  attachments?: ReturnType<typeof attachmentHint>,
  interaction?: LayerInteraction | null,
): z.infer<typeof LayerEntrySchema> {
  return {
    layerId: layer.id,
    slug: layer.slug,
    title: layer.title,
    styleLayerIds: spec.layers.map((l) => ourLayerId(layer.slug, l.id)),
    visible,
    opacity,
    searchable,
    // How the viewer's popups show its features (D-158).
    popupTitle: popupTitleOf(layer),
    fields: fieldViews(layer),
    legend: legendOf(spec),
    group,
    ...(filter ? { filtered: true as const } : {}),
    ...(attachments ? { attachments } : {}),
    ...(interaction ? { interaction } : {}),
  };
}

/** The map's own basemap; one deleted since falls back as the foreign key will. */
export function basemapOf(
  map: Pick<CachedMap, "basemapId" | "noBasemap">,
  snapshot: Pick<CatalogSnapshot, "basemaps">,
): Basemap | undefined {
  if (map.noBasemap) return undefined;
  return (
    (map.basemapId ? snapshot.basemaps.find((b) => b.id === map.basemapId) : undefined) ??
    snapshot.basemaps.find((b) => b.isDefault)
  );
}

/** The basemaps that the map's page lets visitors choose from (D-203), its own first. */
function basemapChoices(
  map: CachedMap,
  snapshot: Pick<CatalogSnapshot, "basemaps">,
): { id: string; name: string }[] {
  const ids = (map.design?.panels ?? []).flatMap((panel) =>
    panel.blocks.flatMap((block) => (block.type === "basemaps" ? block.basemaps : [])),
  );
  if (ids.length === 0) return [];
  const own = basemapOf(map, snapshot);
  const known = [...new Set(ids)].flatMap((id) => {
    const basemap = snapshot.basemaps.find((b) => b.id === id);
    return basemap && basemap !== own ? [basemap] : [];
  });
  return [...(own ? [own] : []), ...known].map(({ id, name }) => ({ id, name }));
}

/**
 * What the page needs to filter its layers by itself (D-213): the types of the
 * fields that the design's filters name, and the key, which tiles have as the id.
 */
function filterFields(design: MapDesign, layers: readonly CachedLayer[]) {
  const targets = dataBlocks(design).flatMap(filterTargets);
  return Object.fromEntries(
    layers.flatMap((layer) => {
      const named = new Set(targets.filter((t) => t.layer === layer.id).map((t) => t.field));
      const attributes = layer.attributes
        .filter((a) => named.has(a.name))
        .map(({ name, type }) => ({ name, type }));
      if (attributes.length === 0) return [];
      const { kind, sourceType, primaryKey } = layer;
      const key = primaryKey !== null && named.has(primaryKey) ? primaryKey : null;
      return [[layer.id, { kind, sourceType, primaryKey: key, attributes }]];
    }),
  );
}

export type MapStyles = ReturnType<typeof createMapStyles>;

export function createMapStyles(deps: MapStyleDeps) {
  const { pubBaseUrl } = deps;

  /** The base document for a basemap; one that cannot be fetched is left out. */
  async function baseStyle(basemap: Basemap | undefined): Promise<BaseStyle> {
    if (basemap?.type === "raster_tiles") return { kind: "raster", basemap };
    if (basemap?.type === "vector_style") {
      const remote = await deps.basemapStyles.get(basemap.url);
      return remote
        ? { kind: "vector", basemap, style: remote.style, styleUrl: remote.styleUrl }
        : { kind: "none", reason: "unavailable" };
    }
    return { kind: "none", reason: "not_requested" };
  }

  /**
   * A layer's tile URL. `query` names the map the tiles are read through
   * (D-071) and repeats credentials that came in the query string, so the map
   * client keeps sending them; a header credential is the client's to add (D-044).
   */
  function tilesUrl(layer: CachedLayer, query: string): string {
    return `${deps.ogcBaseUrl}/collections/${encodeURIComponent(layer.slug)}/tiles/WebMercatorQuad/{z}/{y}/{x}${query}`;
  }

  /**
   * A layer to draw: kartaCMS's tiles on /ogc, an uploaded raster's tiles
   * (imagery on /ogc, data on /pub, D-105), or a remote layer's source,
   * proxied through /pub or the remote address itself (D-095).
   */
  function styled(
    layer: CachedLayer,
    query: string,
  ): Pick<StyledLayer, "layer" | "tilesUrl" | "source"> {
    // A browser may keep the tiles of a build that the address names (D-242).
    if (layer.build) {
      const build = `${BUILD_PARAM}=${layer.build.id}`;
      query = query ? `${query}&${build}` : `?${build}`;
    }
    const raster = rasterTilesUrl(layer, { ogcBaseUrl: deps.ogcBaseUrl, pubBaseUrl }, query);
    const source = raster ? rasterSource(layer, raster) : undefined;
    if (raster && source) return { layer, tilesUrl: raster, source };
    const url = tilesUrl(layer, query);
    if (!isRemote(layer)) return { layer, tilesUrl: url };
    return {
      layer,
      tilesUrl: url,
      source: remoteSource(layer, proxyTilesUrl(pubBaseUrl, layer.slug, query)),
    };
  }

  /** What the style says of a layer's attachments, if this caller would be given them (D-186). */
  function attachmentsOf(
    who: TileCaller,
    layer: CachedLayer,
    via: CachedMap | undefined,
    snapshot: CatalogSnapshot,
  ) {
    const given = deps.attachments && attachmentAccess(who, layer, via, snapshot).read;
    return given ? attachmentHint(layer) : undefined;
  }

  /** The style of a map with the layers this caller reads, and those layers. */
  async function map({
    who,
    map,
    saved = map,
    snapshot,
    basemap,
    query,
    plain = false,
    images = `${pubBaseUrl}/maps/${encodeURIComponent(saved.slug)}/images/`,
  }: MapStyleInput): Promise<{ style: StyleSpecification; layers: CachedLayer[] }> {
    const layers: (StyledLayer & {
      groupId: string | null;
      searchable: boolean;
      attachments: ReturnType<typeof attachmentHint>;
      interaction: LayerInteraction | null | undefined;
    })[] = [];
    for (const ml of map.layers) {
      const layer = snapshot.layersById.get(ml.layerId);
      // Not served (gone) or not readable by this caller: left out. Raster
      // and remote layers are drawn like the others, in the map's order (D-095).
      const access = layer ? layerAccess(who, layer, saved, snapshot) : undefined;
      if (!layer || !access?.read) continue;
      // A layer that only the draft has can't be searched through the map yet.
      const known = mapHasLayer(saved, layer.id);
      layers.push({
        // No bounds, nor a fitted view, from every row for a caller under a row rule (D-113).
        ...styled(metadataView(layer, access.rowFilter), query),
        spec: layerSpec(snapshot, layer, ml),
        visible: ml.visible,
        opacity: ml.opacity,
        below: ml.below ?? null,
        // One that no longer fits the layer shows none of it (D-175).
        filter: ml.filter === "invalid" ? HIDE_ALL : ml.filter?.expression,
        groupId: ml.groupId ?? null,
        interaction: ml.interaction,
        searchable: deps.featureSearch && known && isSearchable(layer) && ml.filter !== "invalid",
        attachments:
          !known || ml.filter === "invalid"
            ? undefined
            : attachmentsOf(who, layer, saved, snapshot),
      });
    }

    // Nothing tells of a layer this caller doesn't get, not even a chart's heading (D-170) or its id (D-223).
    const design =
      map.design && designForReader(map.design, (id) => layers.some((l) => l.layer.id === id));

    // The map's changes are to its own basemap, not to one a visitor chose instead (D-205).
    const own = basemap !== undefined && basemap.id === basemapOf(map, snapshot)?.id;
    const terrain = map.design?.scene?.terrain;
    const ground = layers.find((l) => l.layer.id === terrain?.layer)?.source;
    const style = assembleStyle({
      name: map.title,
      base: await baseStyle(basemap),
      layers,
      basemapLook: own && !plain ? map.design?.basemap : undefined,
      scene: plain ? undefined : map.design?.scene,
      terrain:
        !plain && terrain && ground?.type === "raster-dem"
          ? { source: ground, exaggeration: terrain.exaggeration ?? 1 }
          : undefined,
      assets: styleAssets(snapshot, { pubBaseUrl, bundledFonts: deps.bundledFonts }),
      view: map.view,
      metadata: {
        "karta:map": map.id,
        "karta:mapSlug": saved.slug,
        "karta:description": map.description,
        "karta:visibility": map.visibility,
        // Beside the page, where its author's CSS doesn't reach.
        ...(deps.personalMapNote && saved.personal && saved.visibility === "public"
          ? { "karta:note": deps.personalMapNote }
          : {}),
        // What the viewer's search box offers (D-134, D-135).
        "karta:search": {
          features: layers.some((l) => l.searchable),
          places: deps.placeSearch,
        },
        // For a viewer's layer switcher: which style layers make up each map layer.
        "karta:layers": layers.map((l) =>
          layerEntry(l, l.searchable, l.groupId, l.attachments, l.interaction),
        ),
        // Only those with a layer this caller gets (D-174).
        "karta:groups": groupsInUse(
          map.groups ?? [],
          layers.map((l) => ({ layerId: l.layer.id, groupId: l.groupId })),
        ),
        // Only for a map that has one: without it, the viewer's page is as it always was.
        ...(design
          ? {
              "karta:design": design,
              "karta:filterFields": filterFields(
                design,
                layers.map((l) => l.layer),
              ),
              "karta:images": images,
              "karta:basemaps": basemapChoices(map, snapshot),
            }
          : {}),
      },
    });
    return { style, layers: layers.map((l) => l.layer) };
  }

  return { base: baseStyle, styled, attachmentsOf, map };
}
