/**
 * The map editor (/maps/:id): a full-screen map with a column of buttons, each
 * opening a drawer over it (D-202). It is the author's workbench; what visitors
 * get is the viewer's page. Changes stay in a draft until Save, which
 * sends the whole draft with the revision it started from (D-069). Non-admins
 * edit their own maps without Share, and open other people's public maps
 * read-only (D-085). Each successful Save also takes a thumbnail of the canvas
 * for the catalogue (D-123); that never holds up or fails the save.
 */

import { hasPage, type MapDesign } from "@karta/job-types/map-page";
import { type BasemapLayer, basemapColors } from "@karta/job-types/map-scene";
import type { Map as MapLibreMap } from "maplibre-gl";
import {
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { IconType } from "react-icons";
import { GrOverview } from "react-icons/gr";
import { LiaInfoSolid } from "react-icons/lia";
import {
  LuGlobe,
  LuHistory,
  LuLayers,
  LuMonitor,
  LuMousePointerClick,
  LuPalette,
  LuPanelsTopLeft,
  LuRedo2,
  LuSmartphone,
  LuUndo2,
} from "react-icons/lu";
import { PiTelevision } from "react-icons/pi";
import { TbLiveView } from "react-icons/tb";
import useSWR, { useSWRConfig } from "swr";
import { Link, useLocation, useSearch } from "wouter";
import { ApiError, api } from "../api/client.ts";
import type {
  Basemap,
  KartaMap,
  Layer,
  MapLayerInput,
  MapRestoreResult,
  MapVersion,
  Style,
  StyleLayer,
} from "../api/types.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { fieldViews } from "../fields/layerFields.ts";
import { cx } from "../layers/shared.tsx";
import { isTyping } from "../layout/sidebarState.ts";
import {
  captureErrorMessage,
  previewUrl,
  thumbnailFromFile,
  uploadMapThumbnail,
} from "../map/thumbnail.ts";
import { useMapImages } from "../map/useMapImages.ts";
import { isDataRaster } from "../raster/raster.ts";
import { showUnfinished } from "../styles/unfinished.ts";
import {
  Alert,
  Badge,
  Breadcrumbs,
  Button,
  ConfirmDialog,
  EmptyState,
  Fieldset,
  IconButton,
  Spinner,
  Toggle,
  ToggleGroup,
  Tooltip,
} from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { useUnsavedChangesGuard } from "../ui/useUnsavedChangesGuard.tsx";
import {
  basemapParam,
  basemapValue,
  draftFromMap,
  type Extent,
  MAX_MAP_LAYERS,
  type MapDraft,
  mapStyleUrl,
  sameDraft,
  saveBody,
  unionExtent,
  validateDraft,
  withBasemapValue,
} from "./draft.ts";
import { BasemapDrawer } from "./editor/BasemapDrawer.tsx";
import { AboutDrawer, ViewDrawer } from "./editor/BasicDrawers.tsx";
import { dataSource } from "./editor/dataSource.ts";
import {
  addPanel,
  changeDesign,
  type DesignChange,
  findBlock,
  MAX_BLOCKS,
  MAX_PANELS,
  placeBlock,
  removeBlock,
  updatePanel,
  usualDesign,
} from "./editor/design.ts";
import { type DrawerDef, EditorDrawer, EditorRail, GLASS } from "./editor/EditorDrawer.tsx";
import { EditorPage } from "./editor/EditorPage.tsx";
import { HistoryDrawer } from "./editor/HistoryDrawer.tsx";
import { InteractionDrawer } from "./editor/InteractionDrawer.tsx";
import { LayerStyles } from "./editor/LayerStyles.tsx";
import { LayoutDrawer } from "./editor/LayoutDrawer.tsx";
import { LookDrawer } from "./editor/LookDrawer.tsx";
import { MapReadout } from "./editor/MapReadout.tsx";
import { PageEditing } from "./editor/PageEditing.tsx";
import { useDraftHistory } from "./editor/useDraftHistory.ts";
import { useDraftPage } from "./editor/useDraftPage.tsx";
import { useServerDraft } from "./editor/useServerDraft.ts";
import { useSharedCamera } from "./editor/useSharedCamera.ts";
import { ViewSettings } from "./editor/ViewSettings.tsx";
import { leftOutLines, versionLabel, versionUrl } from "./editor/versions.ts";
import { addLayers, layersOf, updateLayer } from "./items.ts";
import { forgetLastMap, useLastMap, useRememberedMap } from "./lastMap.ts";
import { drawnFilter } from "./layerFilter.ts";
import { layerNames, UNSEEN_LAYER } from "./layerNames.ts";
import { isMapsList } from "./list.ts";
import type { MapCanvasController } from "./MapCanvas.tsx";
import { type LayerInfo, MapLayersPanel } from "./MapLayersPanel.tsx";
import { mapMessage } from "./messages.ts";
import { chooseStyleLayers, type OverlayLayerInput } from "./overlay.ts";
import { canEditMap, canWithdrawMap, lockedReason, mapOwnerId, mapOwnerName } from "./ownership.ts";
import { ShareDialog } from "./ShareDialog.tsx";

// MapLibre is most of the bundle: load it only where a map is shown.
const MapCanvas = lazy(() =>
  import("./MapCanvas.tsx").then((module) => ({ default: module.MapCanvas })),
);

interface TeamGrant {
  id: string;
  name: string;
  layers: { id: string; title: string }[];
}

/** What a 409 `share_grants_layers` on Save would let teams read; null for any other error (D-168). */
function teamGrants(error: unknown): TeamGrant[] | null {
  if (!(error instanceof ApiError) || error.code !== "share_grants_layers") return null;
  const { teams } = error.details;
  return Array.isArray(teams) ? (teams as TeamGrant[]) : null;
}

/** A layer's filter (D-175) or own style (D-205) the server refused, for as long as the draft keeps it. */
interface Refused {
  layerId: string;
  part: "filter" | "style";
  value: MapLayerInput["filter"] | MapLayerInput["style"];
  reason: string;
}

function refusedPart(error: unknown, layers: readonly MapLayerInput[]): Refused | null {
  if (!(error instanceof ApiError)) return null;
  const part =
    error.code === "invalid_style"
      ? "style"
      : error.code === "invalid_filter" || error.code === "filter_not_supported"
        ? "filter"
        : null;
  if (!part) return null;
  const { layerId, reason } = error.details;
  const layer = layers.find((item) => item.layerId === layerId);
  if (!layer) return null;
  return {
    layerId: layer.layerId,
    part,
    value: layer[part],
    reason: typeof reason === "string" ? reason : error.message,
  };
}

const NO_ERRORS: Record<string, string> = {};

/** Save refusals that mean something the draft names was deleted since it was loaded. */
const DELETED_MEANWHILE = new Set(["style_not_found", "basemap_not_found", "layer_not_found"]);

type DrawerId =
  "layers" | "basemap" | "layout" | "look" | "interaction" | "view" | "details" | "history";

const FULL = { dateStyle: "medium", timeStyle: "short" } as const;

/** On a phone the drawers cover most of the map, so it starts without one. */
const isNarrow = () => window.matchMedia?.("(max-width: 47.99rem)").matches ?? false;

export function MapEditorPage({ id }: { id: string }) {
  const user = useCurrentUser();
  const key = `/api/maps/${encodeURIComponent(id)}`;
  const { data, error, isLoading, mutate } = useSWR<{ map: KartaMap }, ApiError>(key);
  // Bumped by "Reload" after a conflict, to start a fresh editor on the latest map.
  const [generation, setGeneration] = useState(0);
  // The sidebar led here, and the map is gone meanwhile: the list is what helps.
  const [, navigate] = useLocation();
  const remembered = useMemo(() => useLastMap.getState().last?.mapId === id, [id]);
  const gone = error?.status === 404;
  useEffect(() => {
    if (!gone || !remembered) return;
    forgetLastMap();
    navigate("/maps", { replace: true });
  }, [gone, remembered, navigate]);

  let content: React.ReactNode;
  if (isLoading) {
    content = (
      <div className="flex justify-center py-12">
        <Spinner label="Loading map" />
      </div>
    );
  } else if (error?.status === 404) {
    content = (
      <EmptyState
        title="Map not found"
        action={
          <Link href="/maps" className="text-sm text-link hover:underline">
            Back to maps
          </Link>
        }
      >
        It may have been deleted, or the link is wrong.
      </EmptyState>
    );
  } else if (error || !data) {
    content = (
      <Alert title="The map could not be loaded">
        {error?.message ?? "The server's answer could not be read. Reload the page."}
      </Alert>
    );
  } else {
    return (
      <MapEditor
        key={`${data.map.id}:${generation}`}
        initial={data.map}
        userId={user.id}
        canAdminister={can(user, "administer")}
        canWithdraw={canWithdrawMap(data.map, user)}
        readOnly={!canEditMap(data.map, user) && !data.map.canEditWithoutClosed}
        ownMap={mapOwnerId(data.map) === user.id}
        onSaved={(map) => mutate({ map }, { revalidate: false })}
        onReload={async () => {
          await mutate();
          setGeneration((value) => value + 1);
        }}
      />
    );
  }
  return <div className="p-6 md:p-8">{content}</div>;
}

/** The layers that the address asks to put on the map. */
function useAddedLayers(): string[] | null {
  const ids = new URLSearchParams(useSearch()).get("add");
  return useMemo(() => ids?.split(",") ?? null, [ids]);
}

function MapEditor({
  initial,
  userId,
  canAdminister,
  canWithdraw,
  readOnly,
  ownMap,
  onSaved,
  onReload,
}: {
  initial: KartaMap;
  userId: string;
  /** Admins share every way; owners as the Share dialog allows (D-133, D-170). */
  canAdminister: boolean;
  /** The caller may make it private or delete it, even when they may not change it (D-170). */
  canWithdraw: boolean;
  /** Someone else's map, or one locked to admins: the panel shows it, nothing can change. */
  readOnly: boolean;
  /** The caller owns it: read-only then means public or shared with a map key (D-113). */
  ownMap: boolean;
  onSaved: (map: KartaMap) => void;
  onReload: () => Promise<void>;
}) {
  const { mutate: globalMutate } = useSWRConfig();
  const { data: layersData, isValidating: layersLoading } = useSWR<{ layers: Layer[] }, ApiError>(
    "/api/layers",
  );
  const { data: basemapsData } = useSWR<{ basemaps: Basemap[] }, ApiError>("/api/basemaps");
  const basemaps = basemapsData?.basemaps;
  const defaultBasemap = basemaps?.find((basemap) => basemap.isDefault);

  /** The map as the canvas first loaded it: the basemap override is relative to it. */
  const [baseline] = useState(initial);
  const [saved, setSaved] = useState(initial);
  const history = useDraftHistory<MapDraft>(() => draftFromMap(initial));
  const { draft } = history;
  /** `?page` opens the map as visitors see it: a finished one explains itself that way (D-219). */
  const asPage = new URLSearchParams(useSearch()).has("page");
  const [drawer, setDrawer] = useState<DrawerId | null>(() =>
    isNarrow() || asPage ? null : "layers",
  );
  const savedDraft = useMemo(() => draftFromMap(saved), [saved]);
  /** Bottom first. */
  const draftLayers = useMemo(() => layersOf(draft.items), [draft.items]);
  const dirty = !readOnly && !sameDraft(draft, savedDraft);
  const withdrawable = readOnly && ownMap && canWithdraw && saved.visibility === "public";
  const errors = validateDraft(draft);
  const valid = Object.keys(errors).length === 0;

  const [saving, setSaving] = useState(false);
  const [slugTaken, setSlugTaken] = useState<string | null>(null);
  /** Why Save was refused in a way only a reload fixes; null when it was not. */
  const [conflict, setConflict] = useState<"changed" | "deleted" | null>(null);
  const [refused, setRefused] = useState<Refused | null>(null);
  /** The teams a save would open layers to, while the admin is asked about it. */
  const [grants, setGrants] = useState<TeamGrant[] | null>(null);
  const [reloading, setReloading] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [withdrawing, setWithdrawing] = useState(false);
  const kept = useServerDraft({
    mapId: initial.id,
    enabled: !readOnly,
    revision: saved.revision,
    draft,
    saved: savedDraft,
  });
  // What the server keeps is offered again next time (D-207).
  const { dialog: guardDialog } = useUnsavedChangesGuard(
    dirty && kept.state !== "kept",
    "The latest changes are not kept yet. They are lost if you leave.",
  );
  const [previewing, setPreviewing] = useState(false);
  /** The layers whose settings are open, also after another drawer. */
  const [openLayers, setOpenLayers] = useState<ReadonlySet<string>>(new Set());
  const [following, setFollowing] = useState(false);

  /** Opens the visitor's page of the draft in a tab of its own, which then follows it. */
  async function openPreview() {
    // At once, or the browser takes it for a pop-up nobody asked for.
    const tab = window.open("", "_blank");
    setPreviewing(true);
    try {
      const address = `/preview/${await kept.open()}`;
      if (tab) tab.location.href = address;
      else toast.error("Your browser blocked the new tab.", "The preview could not be opened");
    } catch (error) {
      tab?.close();
      toast.error(mapMessage(error), "The preview could not be opened");
    } finally {
      setPreviewing(false);
    }
  }

  const [stylesById, setStylesById] = useState<Record<string, Style[]>>({});
  const onStyles = useCallback(
    (layerId: string, styles: Style[]) =>
      setStylesById((current) =>
        current[layerId] === styles ? current : { ...current, [layerId]: styles },
      ),
    [],
  );

  /** Layers without a style of their own, by slug: the server's starting style, for their legend. */
  const [startingStyles, setStartingStyles] = useState<Record<string, StyleLayer[]>>({});
  const onStartingStyle = useCallback(
    (slug: string, layers: StyleLayer[]) =>
      setStartingStyles((current) => ({ ...current, [slug]: layers })),
    [],
  );
  const [canvasMap, setCanvasMap] = useState<MapLibreMap | null>(null);
  /** The colours of the basemap on the canvas, for the fields of the Basemap drawer. */
  const [basemapLayers, setBasemapLayers] = useState<readonly BasemapLayer[] | null>(null);
  const ownColors = useMemo(
    () => (basemapLayers ? basemapColors(basemapLayers) : undefined),
    [basemapLayers],
  );
  const getImage = useMapImages(canvasMap);
  useSharedCamera(canvasMap, following ? kept.id : null);
  useRememberedMap(initial.id, userId, canvasMap);

  // Back in the tab that made these changes: on with them. Undo leads to the saved map.
  const own = kept.offer?.own ? kept.offer.draft : null;
  const { change } = history;
  const { settle } = kept;
  useEffect(() => {
    if (!own) return;
    change(() => own);
    settle();
  }, [own, change, settle]);

  // `?add=` brings the layers of an upload that was started here (D-267), once.
  const [, navigate] = useLocation();
  const toAdd = useAddedLayers();
  useEffect(() => {
    if (!toAdd || readOnly || !kept.ready || !layersData || layersLoading) return;
    navigate(`/maps/${encodeURIComponent(initial.id)}`, { replace: true });
    const onMap = new Set(draftLayers.map(({ layerId }) => layerId));
    const found = layersData.layers.filter(({ id }) => toAdd.includes(id) && !onMap.has(id));
    const added = found.slice(0, Math.max(0, MAX_MAP_LAYERS - onMap.size));
    if (added.length > 0) {
      change((current) => ({
        ...current,
        items: addLayers(
          current.items,
          added.map(({ id }) => id),
        ),
      }));
      const what = added.length === 1 ? `“${added[0]?.title}” is` : `${added.length} layers are`;
      toast.success(`${what} on the map. Save to keep ${added.length === 1 ? "it" : "them"}.`);
    }
    if (added.length < found.length) {
      toast.warning(`A map holds at most ${MAX_MAP_LAYERS} layers, so not all could be added.`);
    }
  }, [
    toAdd,
    readOnly,
    kept.ready,
    layersData,
    layersLoading,
    draftLayers,
    initial.id,
    change,
    navigate,
  ]);

  const infoById = useMemo(() => {
    const info = new Map<string, LayerInfo>();
    for (const { layerId, layer } of saved.layers) {
      const { slug, title, kind } = layer;
      // One the owner can't read any more has no name, and can't be drawn.
      if (slug === null || title === null || kind === null) continue;
      info.set(layerId, { ...layer, slug, title, kind, extent: null });
    }
    for (const layer of layersData?.layers ?? []) info.set(layer.id, layer);
    return info;
  }, [saved.layers, layersData]);

  /** The layers visitors to the public map don't see (D-170). */
  const closedIds = useMemo(
    () => new Set(saved.layers.filter((item) => item.closed).map((item) => item.layerId)),
    [saved.layers],
  );
  /** Those the owner must take off before the map can be saved. */
  const toRemove = saved.canEditWithoutClosed
    ? draftLayers
        .filter((item) => closedIds.has(item.layerId))
        .map((item) => ({ title: infoById.get(item.layerId)?.title ?? null }))
    : [];

  const overlayLayers = useMemo<OverlayLayerInput[]>(
    () =>
      draftLayers.flatMap((layer) => {
        const info = infoById.get(layer.layerId);
        // Vector and raster layers are both drawn (D-095); an unknown layer is not.
        if (!info) return [];
        return [
          {
            slug: info.slug,
            styleId: layer.styleId,
            style: layer.style,
            below: layer.below,
            visible: layer.visible,
            opacity: layer.opacity,
            // A filter needs the layer's attributes: until they are here, the map
            // stays as the server drew it.
            styles: (layer.filter && !layersData ? null : stylesById[layer.layerId]) ?? null,
            filter: layer.filter && drawnFilter(layer.filter, info),
          },
        ];
      }),
    [draftLayers, infoById, stylesById, layersData],
  );

  /** The layers whose heights the ground can have: elevation, in metres. */
  const elevation = useMemo(
    () =>
      draftLayers.flatMap(({ layerId }) => {
        const layer = layersData?.layers.find((item) => item.id === layerId);
        return layer && isDataRaster(layer) ? [{ id: layerId, title: layer.title }] : [];
      }),
    [draftLayers, layersData],
  );
  const wished = draft.design?.scene?.terrain;
  const terrainSlug = draftLayers.some(({ layerId }) => layerId === wished?.layer)
    ? infoById.get(wished?.layer ?? "")?.slug
    : undefined;
  const exaggeration = wished?.exaggeration ?? 1;
  const terrain = useMemo(
    () => (terrainSlug ? { slug: terrainSlug, exaggeration } : null),
    [terrainSlug, exaggeration],
  );
  const ownBasemap = draft.noBasemap
    ? undefined
    : basemaps?.find((item) => (draft.basemapId ? item.id === draft.basemapId : item.isDefault));

  /** What the server said of the filters that the draft still has. */
  const filterErrors = useMemo(() => {
    const errors: Record<string, string> = {};
    for (const { layerId, filter } of draftLayers) {
      if (!filter) continue;
      const before = saved.layers.find((item) => item.layerId === layerId);
      if (refused?.layerId === layerId && refused.value === filter) {
        errors[layerId] = refused.reason;
      } else if (
        before?.filterProblem &&
        before.filter === filter &&
        !infoById.get(layerId)?.attributes
      ) {
        // The panel says it itself where it knows the attributes.
        errors[layerId] = before.filterProblem;
      }
    }
    return errors;
  }, [draftLayers, refused, saved.layers, infoById]);
  const styleErrors = useMemo(() => {
    const layer = draftLayers.find(({ layerId }) => layerId === refused?.layerId);
    return refused?.part === "style" && layer?.style === refused.value
      ? { [refused.layerId]: refused.reason }
      : NO_ERRORS;
  }, [draftLayers, refused]);

  // Once another basemap was saved, the server no longer gives the first one by itself.
  const basemapSaved = useRef(false);
  if (basemapValue(saved) !== basemapValue(baseline)) basemapSaved.current = true;
  const styleUrl = mapStyleUrl(
    saved.slug,
    basemapParam(draft, basemapSaved.current ? null : baseline, defaultBasemap?.id),
  );
  const controllerRef = useRef<MapCanvasController | null>(null);

  /** The thumbnail taken at the last save, shown until the page is left (an object URL). */
  const [localThumbnail, setLocalThumbnail] = useState<string | null>(null);
  useEffect(
    () => () => {
      if (localThumbnail) URL.revokeObjectURL(localThumbnail);
    },
    [localThumbnail],
  );
  const thumbnail =
    localThumbnail ??
    saved.panelThumbnailUrl ??
    (saved.visibility === "public" ? (saved.thumbnailUrl ?? null) : null);
  /** Someone chose the map's picture: the editor takes none of its own (D-230). */
  const chosenRef = useRef(false);
  chosenRef.current = saved.thumbnailChosen === true;
  /** The map with another picture, as the server now has it. */
  const withPicture = (current: KartaMap, thumbnailUrl: string | null, chosen: boolean) => ({
    ...current,
    thumbnailUrl,
    panelThumbnailUrl: thumbnailUrl
      ? `/api/maps/${current.id}/thumbnail?v=${thumbnailUrl.slice(thumbnailUrl.lastIndexOf("/") + 1)}`
      : null,
    thumbnailChosen: chosen,
  });

  /** What changes the map's picture on the server, one at a time and in order. */
  const pictureQueue = useRef<Promise<unknown>>(Promise.resolve());
  function inOrder<T>(work: () => Promise<T>): Promise<T> {
    const run = pictureQueue.current.then(work);
    pictureQueue.current = run.catch(() => {});
    return run;
  }
  /** The saved revision as soon as the server answers: a picture of another one isn't sent. */
  const savedRevision = useRef(initial.revision);
  /** A restore took the map's picture away: a new one is taken once the canvas shows it. */
  const [needsPicture, setNeedsPicture] = useState(false);
  /** The picture taken at a save is on its way: no second one is taken of the same map. */
  const [shotOnWay, setShotOnWay] = useState(false);

  /**
   * The author asked for the automatic picture again (D-230). The chosen one stays
   * until the editor's own, of the saved map, is there to take its place.
   */
  const [unchoosing, setUnchoosing] = useState(false);
  const unchoosingRef = useRef(false);
  unchoosingRef.current = unchoosing;
  /** The automatic picture could not take the chosen one's place: that one stays, and the author hears why. */
  const notUnchosen = (error: unknown) => {
    if (!unchoosingRef.current) return;
    setUnchoosing(false);
    toast.error(captureErrorMessage(error), "The chosen picture stays");
  };

  /** Uploads a picture of the map as saved. Any failure only warns: the map is saved already. */
  async function saveThumbnail(mapId: string, shot: Promise<Blob>, revision: number) {
    try {
      const image = await shot;
      await inOrder(async () => {
        if (revision !== savedRevision.current) return;
        setNeedsPicture(false);
        const replace = unchoosingRef.current;
        if (chosenRef.current && !replace) return;
        const { thumbnailUrl, chosen } = await uploadMapThumbnail(
          mapId,
          image,
          replace ? "replace" : "automatic",
        );
        setUnchoosing(false);
        setSaved((current) =>
          current.id === mapId ? withPicture(current, thumbnailUrl, chosen) : current,
        );
        void globalMutate(isMapsList);
        // Someone chose a picture meanwhile, elsewhere: the server kept that one.
        setLocalThumbnail(chosen ? null : previewUrl(image));
      });
    } catch (error) {
      console.warn("The map's thumbnail was not saved.", error);
      notUnchosen(error);
    }
  }
  const saveThumbnailRef = useRef(saveThumbnail);
  saveThumbnailRef.current = saveThumbnail;

  /** The author's own picture (D-230): sent now, and kept at every save. Rejects with why not. */
  async function choosePicture(file: File) {
    const image = await thumbnailFromFile(file);
    await inOrder(async () => {
      const { thumbnailUrl } = await uploadMapThumbnail(saved.id, image, "chosen");
      setNeedsPicture(false);
      setUnchoosing(false);
      setSaved((current) => withPicture(current, thumbnailUrl, true));
      void globalMutate(isMapsList);
      setLocalThumbnail(previewUrl(image));
    });
  }

  /**
   * Back to the editor's own picture. It is taken of the saved map: at once when the
   * canvas shows it, else at the next save or once the changes are undone. Until it
   * is stored the chosen picture stays, so a public map is never without one.
   */
  function automaticPicture() {
    setUnchoosing(true);
    setNeedsPicture(true);
  }
  /** Takes that back while it waits for the save. */
  function keepPicture() {
    setUnchoosing(false);
    setNeedsPicture(false);
  }

  // Only of what is saved: while the canvas shows other changes it waits for a save or an undo.
  // biome-ignore lint/correctness/useExhaustiveDependencies: each draft is drawn anew, and `canvasMap` says when the canvas can be asked.
  useEffect(() => {
    if (!needsPicture || dirty || shotOnWay) return;
    const capture = controllerRef.current?.captureSettled;
    if (typeof capture !== "function") return;
    const waiting = new AbortController();
    capture(waiting.signal).then(
      (image) => {
        if (waiting.signal.aborted) return;
        void saveThumbnailRef.current(initial.id, Promise.resolve(image), saved.revision);
      },
      (error) => {
        if (waiting.signal.aborted) return;
        setNeedsPicture(false);
        console.warn("The map's thumbnail could not be taken.", error);
        notUnchosen(error);
      },
    );
    return () => waiting.abort();
  }, [needsPicture, dirty, shotOnWay, draft, canvasMap, initial.id, saved.revision]);

  const update = (change: Partial<MapDraft>) => {
    if (change.slug !== undefined) setSlugTaken(null);
    // Rows that come, go or move are steps of their own; an opacity being dragged isn't.
    const moved =
      change.items &&
      JSON.stringify(layersOf(change.items).map((item) => [item.layerId, item.groupId])) !==
        JSON.stringify(draftLayers.map((item) => [item.layerId, item.groupId]));
    history.change(
      (current) => ({ ...current, ...change }),
      moved ? undefined : Object.keys(change).join(),
    );
  };

  const historyRef = useRef(history);
  historyRef.current = history;
  useEffect(() => {
    if (readOnly) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
      // In a text field the browser's own undo is what people expect.
      if (isTyping(event.target)) return;
      const key = event.key.toLowerCase();
      const redo = (key === "z" && event.shiftKey) || (key === "y" && !event.shiftKey);
      if (key !== "z" && !redo) return;
      event.preventDefault();
      if (redo) historyRef.current.redo();
      else historyRef.current.undo();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [readOnly]);

  /** Visibility and sharing aren't in the draft or the revision: takes only them from an answer. */
  function takeSharing(map: KartaMap) {
    const next = {
      ...saved,
      visibility: map.visibility,
      activeKeyCount: map.activeKeyCount,
      canMakePublic: map.canMakePublic,
      canEditWithoutClosed: map.canEditWithoutClosed,
      // Which layers visitors see follows the visibility.
      layers: saved.layers.map((item) => ({
        ...item,
        closed: map.layers.find((other) => other.layerId === item.layerId)?.closed ?? item.closed,
      })),
      ...(map.canEdit === undefined ? {} : { canEdit: map.canEdit }),
      ...(map.teams ? { teams: map.teams } : {}),
    };
    setSaved(next);
    onSaved(next);
  }

  /** For an owner who may not change their public map any more, but may still close it (D-170). */
  async function makePrivate() {
    setWithdrawing(true);
    try {
      const result = await api<{ map: KartaMap }>(
        `/api/maps/${encodeURIComponent(saved.id)}/visibility`,
        { method: "POST", body: { visibility: "private" } },
      );
      takeSharing(result.map);
      void globalMutate(isMapsList);
      toast.success("The map is private.");
    } catch (error) {
      toast.error(mapMessage(error), "The map could not be made private");
    } finally {
      setWithdrawing(false);
    }
  }

  /** With `grantLayers`, teams the map is shared with also read its new layers through it. */
  async function save(grantLayers = false) {
    // A number typed in a layer's style that is wrong: the map would be saved with the one before.
    if (showUnfinished("The map is not saved")) return;
    setSaving(true);
    setSlugTaken(null);
    // Taken now, while the canvas shows the draft; sent only once the save succeeds.
    const capture = controllerRef.current?.captureThumbnail;
    let shot: Promise<Blob> | null = null;
    // Not of a map whose picture someone chose (D-230), unless they want the automatic one back.
    if (typeof capture === "function" && (!chosenRef.current || unchoosingRef.current)) {
      try {
        shot = capture();
        // Never an unhandled rejection when the save fails and the picture is dropped.
        shot.catch(() => {});
      } catch (error) {
        console.warn("The map's thumbnail could not be taken.", error);
      }
    }
    try {
      const result = await api<{ map: KartaMap }>(`/api/maps/${saved.id}`, {
        method: "PUT",
        body: { ...saveBody(draft, saved.revision), ...(grantLayers ? { grantLayers: true } : {}) },
      });
      savedRevision.current = result.map.revision;
      setGrants(null);
      setSaved(result.map);
      history.replace(draftFromMap(result.map));
      onSaved(result.map);
      void globalMutate(isMapsList);
      toast.success("Saved.");
      if (shot) {
        setShotOnWay(true);
        void saveThumbnail(result.map.id, shot, result.map.revision).finally(() =>
          setShotOnWay(false),
        );
      }
    } catch (error) {
      const asked = teamGrants(error);
      setGrants(asked);
      if (asked) return;
      const part = refusedPart(error, draftLayers);
      setRefused(part);
      if (part) {
        setDrawer("layers");
        const title = infoById.get(part.layerId)?.title ?? UNSEEN_LAYER;
        toast.error(`${title}: ${part.reason}`, `The map can't use this ${part.part}`);
        return;
      }
      if (error instanceof ApiError && error.code === "map_changed") setConflict("changed");
      else if (error instanceof ApiError && DELETED_MEANWHILE.has(error.code))
        setConflict("deleted");
      else if (error instanceof ApiError && error.code === "map_slug_taken") {
        setSlugTaken(error.message || "Another map uses this slug.");
        setDrawer("details");
      } else toast.error(mapMessage(error), "The map could not be saved");
    } finally {
      setSaving(false);
    }
  }

  /** Saves the map as an earlier version has it (D-217). Rejects with what the dialog should say. */
  async function restore(version: MapVersion, openLayers?: string[]) {
    let result: MapRestoreResult;
    try {
      // In the pictures' order: one of the map as it was must not reach the server after this.
      result = await inOrder(async () => {
        const answer = await api<MapRestoreResult>(`${versionUrl(saved.id, version.id)}/restore`, {
          method: "POST",
          body: { revision: saved.revision, ...(openLayers && { openLayers }) },
        });
        savedRevision.current = answer.map.revision;
        return answer;
      });
    } catch (error) {
      if (!(error instanceof ApiError && error.code === "map_changed")) throw error;
      setConflict("changed");
      return;
    }
    const { map, leftOut } = result;
    setSaved(map);
    // A step of its own, as Discard: Undo goes back to what the editor had.
    history.change(() => draftFromMap(map));
    setSlugTaken(null);
    setRefused(null);
    setLocalThumbnail(null);
    setUnchoosing(false);
    setNeedsPicture(true);
    onSaved(map);
    void globalMutate(isMapsList);
    const left = leftOutLines(leftOut);
    if (left.length === 0) toast.success(`Restored ${versionLabel(version)}.`);
    else {
      toast.warning(
        left.map((line) => <p key={line}>{line}</p>),
        `Restored ${versionLabel(version)}, but not all of it`,
      );
    }
  }

  const fitToLayers = () => {
    update({ view: null });
    const extent = unionExtent(
      draftLayers.flatMap((layer) => {
        const info = infoById.get(layer.layerId);
        return info ? [info] : [];
      }),
    );
    if (extent) controllerRef.current?.fitExtent(extent);
  };

  const drawers: DrawerDef<DrawerId>[] = [
    {
      id: "layers",
      label: "Layers",
      icon: LuLayers,
      problem:
        errors.groups !== undefined || Object.keys({ ...filterErrors, ...styleErrors }).length > 0,
    },
    { id: "basemap", label: "Basemap", icon: LuGlobe },
    { id: "view", label: "View", icon: GrOverview },
    { id: "interaction", label: "Interaction", icon: LuMousePointerClick },
    { id: "layout", label: "Layout", icon: LuPanelsTopLeft, problem: errors.blocks !== undefined },
    { id: "look", label: "Look", icon: LuPalette },
    {
      id: "details",
      label: "About",
      icon: AboutIcon,
      problem: Boolean(errors.title || errors.slug || errors.description || slugTaken),
    },
    ...(readOnly ? [] : [{ id: "history" as const, label: "History", icon: LuHistory }]),
  ];
  /** The visitor's page shows while it is worked on, or when asked for. */
  const [pageOpen, setPageOpen] = useState(asPage);
  const [phone, setPhone] = useState(false);
  const [part, setPart] = useState<string | null>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const paged = hasPage(draft.design) ? draft.design : null;
  /** Without a layout, visitors get the usual page: with the map's look, if it has one. */
  const [usual] = useState(usualDesign);
  const design =
    paged ??
    (pageOpen || drawer === "look" ? { ...usual, ...draft.design, panels: usual.panels } : null);
  // The usual page is only looked at. Its parts can be moved once Layout has made it the map's own.
  const arranging = drawer === "layout" && paged !== null && !readOnly;
  const framed = design !== null && (pageOpen || drawer === "layout" || drawer === "look");
  const page = useDraftPage({
    draft,
    design: framed ? design : null,
    phone,
    infoById,
    stylesById,
    startingStyles,
    basemaps,
    mapId: initial.id,
    map: canvasMap,
    getImage,
  });
  const sources = useMemo(
    () =>
      [...draftLayers].reverse().flatMap(({ layerId }) => dataSource(infoById.get(layerId)) ?? []),
    [draftLayers, infoById],
  );
  const setDesign = (next: MapDesign | null, what?: string) =>
    history.change((current) => ({ ...current, design: next }), what && `design:${what}`);
  const changePart = (change: DesignChange, what?: string) =>
    history.change(
      (current) => ({ ...current, design: changeDesign(current.design, change) }),
      what && `design:${what}`,
    );
  const drawerLabel = drawers.find((item) => item.id === drawer)?.label;
  const drawable = useMemo(
    () => draftLayers.flatMap(({ layerId }) => (infoById.has(layerId) ? [layerId] : [])),
    [draftLayers, infoById],
  );

  const inspect = useCallback(
    (slug: string) => {
      const info = [...infoById.values()].find((item) => item.slug === slug);
      if (!info) return null;
      const { attributes, geometryColumn = null, fields } = info;
      return {
        title: info.title,
        popupTitle: layersData?.layers.find((item) => item.slug === slug)?.popupTitle ?? null,
        fields: attributes
          ? fieldViews({ attributes, geometryColumn, ...(fields && { fields }) })
          : [],
      };
    },
    [infoById, layersData],
  );

  return (
    // Below md the shell has a top bar of 3.25rem and no height of its own.
    <div className="relative h-[calc(100dvh-3.25rem)] min-h-80 overflow-hidden md:h-full">
      <LayerStyles layerIds={drawable} onStyles={onStyles} />
      <EditorPage
        page={page}
        rootRef={pageRef}
        framed={framed}
        phone={phone && framed}
        drawerOpen={drawer !== null}
        behind={draft.design?.scene?.background}
        editing={
          design &&
          arranging && (
            <PageEditing
              rootRef={pageRef}
              design={design}
              phone={phone}
              selected={part}
              onSelect={setPart}
              onMovePanel={(id, { place, offset }, nudged) =>
                setDesign(
                  updatePanel(design, id, { place, offset }),
                  nudged ? `${id}:nudge` : undefined,
                )
              }
              onMoveBlock={(id, to) => {
                const found = findBlock(design, id);
                if (!found) return;
                if ("panel" in to) {
                  const target = design.panels.find((item) => item.id === to.panel);
                  const full = target !== found.panel && (target?.blocks.length ?? 0) >= MAX_BLOCKS;
                  if (!full) setDesign(placeBlock(design, found.block, to.panel, to.index));
                } else if (design.panels.length < MAX_PANELS) {
                  const next = addPanel(removeBlock(design, id), to.place, [found.block]);
                  setDesign(updatePanel(next.design, next.id, { offset: to.offset }));
                }
              }}
            />
          )
        }
      >
        <div className="absolute inset-0">
          <Suspense
            fallback={
              <div className="flex h-full items-center justify-center">
                <Spinner label="Loading map" />
              </div>
            }
          >
            <MapCanvas
              styleUrl={styleUrl}
              title={draft.title || saved.title}
              layers={overlayLayers}
              basemapLook={draft.design?.basemap}
              scene={draft.design?.scene}
              terrain={terrain}
              controllerRef={controllerRef}
              onMapReady={setCanvasMap}
              onStartingStyle={onStartingStyle}
              onBasemapLayers={setBasemapLayers}
              inspect={inspect}
            />
          </Suspense>
        </div>
      </EditorPage>
      <header className="pointer-events-none absolute inset-x-3 top-3 z-20 flex flex-wrap items-start justify-between gap-2">
        {/* A container: what the readout has room for depends on the buttons beside it. */}
        <div className="@container flex min-w-48 flex-1 items-start gap-2 md:min-w-64">
          <div
            className={cx(
              GLASS,
              "pointer-events-auto min-w-0 max-w-full rounded-lg px-3 py-1 md:max-w-xl",
            )}
          >
            {/* One line always: a long title is cut, and whole in its tooltip. */}
            <div className="flex min-h-8.5 min-w-0 items-center gap-x-2 whitespace-nowrap">
              <Breadcrumbs className="mb-0! shrink-0" items={[{ label: "Maps", href: "/maps" }]} />
              <span className="text-neutral-400" aria-hidden>
                /
              </span>
              <h1
                className="min-w-0 truncate text-sm font-semibold text-neutral-900"
                title={draft.title}
              >
                {draft.title || "Untitled map"}
              </h1>
              {saved.visibility === "public" && (
                <span className={cx("shrink-0", dirty && "@max-xs:hidden")}>
                  <Badge tone="green">Public</Badge>
                </span>
              )}
              {dirty && (
                <span className="shrink-0">
                  <Badge
                    tone={kept.state === "failed" ? "red" : "amber"}
                    title={
                      kept.state === "failed"
                        ? "They could not be kept on the server. It is tried again; don't close this tab."
                        : "Kept for you. Visitors see them once you save."
                    }
                  >
                    {kept.state === "failed" ? "Changes not kept" : "Unsaved changes"}
                  </Badge>
                </span>
              )}
            </div>
            {readOnly && (
              <div className="mt-1 space-y-2 pb-1 text-sm text-neutral-600">
                <p>
                  {ownMap
                    ? `Your map ${lockedReason(saved) ?? "is locked"}, so only admins can change it.${withdrawable ? " You can still make it private, or delete it in Maps." : ""}`
                    : `${mapOwnerName(saved) ? `${mapOwnerName(saved)}'s map.` : "Someone else's map."} You can look, but not change it.`}
                </p>
                {withdrawable && (
                  <div className="flex gap-2">
                    <Button busy={withdrawing} onClick={() => void makePrivate()}>
                      Make private
                    </Button>
                    <Button disabled={withdrawing} onClick={() => setSharing(true)}>
                      Share
                    </Button>
                  </div>
                )}
              </div>
            )}
            {toRemove.length > 0 && (
              <div className="my-1">
                <Alert tone="warning">
                  Visitors no longer see {layerNames(toRemove)}; remove{" "}
                  {toRemove.length === 1 ? "it" : "them"} to save.
                </Alert>
              </div>
            )}
            {kept.state === "elsewhere" && (
              <div className="my-1">
                <Alert tone="warning">
                  You changed this map in another tab or browser. Changes made here are not kept
                  until you decide.{" "}
                  <button
                    type="button"
                    className="font-medium text-link underline"
                    onClick={kept.takeOver}
                  >
                    Go on here
                  </button>
                </Alert>
              </div>
            )}
            {!valid && dirty && (
              <p className="pb-1 text-xs text-red-600">
                Fix what is marked in {problemsIn(drawers)} to save.
              </p>
            )}
          </div>
          <MapReadout map={canvasMap} />
        </div>
        {!readOnly && framed && (
          <div className={cx(GLASS, "pointer-events-auto shrink-0 rounded-lg p-1")}>
            <ToggleGroup
              aria-label="Show the page as on"
              value={[phone ? "phone" : "desktop"]}
              onValueChange={([next]) => next && setPhone(next === "phone")}
              className="flex gap-1"
            >
              <ScreenToggle value="desktop" label="Desktop">
                <LuMonitor className="size-4" aria-hidden />
              </ScreenToggle>
              <ScreenToggle value="phone" label="Phone">
                <LuSmartphone className="size-4" aria-hidden />
              </ScreenToggle>
            </ToggleGroup>
          </div>
        )}
        {!readOnly && (
          <div
            className={cx(
              GLASS,
              "pointer-events-auto flex shrink-0 items-center gap-1 rounded-lg p-1",
              // On a phone: narrower, and in two rows where it is still too wide, so that Save is always there.
              "max-md:max-w-full max-md:flex-wrap max-md:justify-end max-md:gap-0.5 max-md:[&_button]:px-1.5",
            )}
          >
            {/* What changes the view or a step is an icon; what acts on the map is a word. */}
            <IconButton
              label="Show the visitor's page"
              tooltipSide="bottom"
              aria-pressed={framed}
              className={framed ? "bg-primary-50 text-primary-700" : undefined}
              onClick={() => {
                if (framed && (drawer === "layout" || drawer === "look")) setDrawer(null);
                setPageOpen(!framed);
              }}
            >
              <PiTelevision className="size-4" aria-hidden />
            </IconButton>
            <span className="mx-1 h-5 w-px bg-neutral-300 max-md:hidden" aria-hidden />
            <IconButton
              label="Undo"
              tooltipSide="bottom"
              disabled={!history.canUndo || saving}
              onClick={history.undo}
            >
              <LuUndo2 className="size-4" aria-hidden />
            </IconButton>
            <IconButton
              label="Redo"
              tooltipSide="bottom"
              disabled={!history.canRedo || saving}
              onClick={history.redo}
            >
              <LuRedo2 className="size-4" aria-hidden />
            </IconButton>
            {kept.id && (
              <IconButton
                label="Preview follows my view"
                tooltipSide="bottom"
                aria-pressed={following}
                className={following ? "bg-primary-50 text-primary-700" : undefined}
                onClick={() => setFollowing((value) => !value)}
              >
                <TbLiveView className="size-4" aria-hidden />
              </IconButton>
            )}
            <span className="mx-1 h-5 w-px bg-neutral-300 max-md:hidden" aria-hidden />
            <Button
              className={ON_GLASS}
              disabled={!dirty || saving}
              title="Go back to the saved map. Undo brings your changes back."
              onClick={() => {
                history.change(() => savedDraft);
                setSlugTaken(null);
              }}
            >
              Discard
            </Button>
            <Button
              className={ON_GLASS}
              busy={previewing}
              title="Open the visitor's page in a new tab. It follows your changes."
              onClick={() => void openPreview()}
            >
              Preview
            </Button>
            {(canAdminister || ownMap) && (
              <Button className={ON_GLASS} onClick={() => setSharing(true)}>
                Share
              </Button>
            )}
            <Button
              variant="primary"
              busy={saving}
              disabled={!dirty || !valid || toRemove.length > 0}
              onClick={() => void save()}
            >
              Save
            </Button>
          </div>
        )}
      </header>

      <EditorRail drawers={drawers} open={drawer} onOpen={setDrawer} />
      {drawer && drawerLabel && (
        <EditorDrawer
          id={drawer}
          label={drawerLabel}
          at={drawer === "layout" ? part : null}
          onClose={() => setDrawer(null)}
        >
          {/* A disabled fieldset turns the native controls of a read-only map off at once;
              Base UI controls are told (D-140). */}
          <Fieldset
            disabled={readOnly}
            aria-label={readOnly ? `${drawerLabel} (read-only)` : undefined}
            className="min-w-0"
          >
            {drawer === "layers" && (
              <MapLayersPanel
                mapId={initial.id}
                disabled={readOnly}
                items={draft.items}
                infoById={infoById}
                closedIds={closedIds}
                saveOpens={!readOnly && !saved.canEditWithoutClosed}
                allLayers={layersData?.layers}
                onChange={(items, what) =>
                  what
                    ? history.change((current) => ({ ...current, items }), what)
                    : update({ items })
                }
                openIds={openLayers}
                onOpenIds={setOpenLayers}
                basemapHasNames={ownBasemap?.type === "vector_style"}
                map={canvasMap}
                styleErrors={styleErrors}
                groupErrors={errors.groups}
                filterErrors={filterErrors}
                stylesById={stylesById}
                startingStyles={startingStyles}
                getImage={getImage}
                onZoomTo={(layerId) => {
                  const extent = unionExtent([{ extent: infoById.get(layerId)?.extent ?? null }]);
                  if (extent) controllerRef.current?.fitExtent(extent);
                }}
              />
            )}
            {drawer === "basemap" && (
              <BasemapDrawer
                draft={draft}
                basemaps={basemaps}
                colors={ownColors}
                elevation={elevation}
                readOnly={readOnly}
                onBasemap={(value) => history.change((current) => withBasemapValue(current, value))}
                onChange={changePart}
              />
            )}
            {drawer === "layout" && (
              <LayoutDrawer
                page={page}
                mapId={initial.id}
                design={draft.design}
                selected={part}
                onSelect={setPart}
                onChange={setDesign}
                layers={[...draftLayers].reverse().map(({ layerId }) => ({
                  id: layerId,
                  title: infoById.get(layerId)?.title ?? UNSEEN_LAYER,
                }))}
                sources={sources}
                basemaps={basemaps ?? []}
                errors={errors.blocks}
              />
            )}
            {drawer === "look" && <LookDrawer design={draft.design} onChange={changePart} />}
            {drawer === "interaction" && (
              <InteractionDrawer
                layers={[...draftLayers].reverse()}
                infoById={infoById}
                onlyHeat={(layerId) => {
                  const slug = infoById.get(layerId)?.slug;
                  const drawn = overlayLayers.find((layer) => layer.slug === slug);
                  const layers = drawn ? chooseStyleLayers(drawn) : null;
                  return !!layers?.length && layers.every(({ type }) => type === "heatmap");
                }}
                onChange={(layerId, interaction) =>
                  history.change(
                    (current) => ({
                      ...current,
                      items: updateLayer(current.items, layerId, { interaction }),
                    }),
                    `interaction:${layerId}`,
                  )
                }
              />
            )}
            {drawer === "view" && (
              <ViewDrawer
                draft={draft}
                saved={savedDraft}
                onUseCurrent={() => {
                  const view = controllerRef.current?.getView();
                  if (view) update({ view });
                }}
                onFit={fitToLayers}
              >
                <ViewSettings
                  design={draft.design}
                  onChange={changePart}
                  getView={() => controllerRef.current?.getView() ?? null}
                  getArea={() => {
                    const bounds = canvasMap?.getBounds();
                    if (!bounds) return null;
                    const [west, south, east, north] = bounds.toArray().flat() as Extent;
                    // Past the edge of the world there is nothing to keep out.
                    return unionExtent([{ extent: [west, south, east, north] }]);
                  }}
                  onGo={({ center, zoom, bearing = 0, pitch = 0 }) =>
                    canvasMap?.flyTo({ center, zoom, bearing, pitch })
                  }
                  visible={draftLayers.flatMap((item) => (item.visible ? [item.layerId] : []))}
                />
              </ViewDrawer>
            )}
            {drawer === "details" && (
              <AboutDrawer
                draft={draft}
                savedSlug={saved.slug}
                errors={errors}
                slugTaken={slugTaken}
                thumbnail={thumbnail}
                thumbnailChosen={saved.thumbnailChosen === true}
                automatic={
                  unchoosing && saved.thumbnailChosen === true ? (dirty ? "save" : "now") : null
                }
                readOnly={readOnly}
                onChange={update}
                onUsePicture={choosePicture}
                onAutomaticPicture={automaticPicture}
                onKeepPicture={keepPicture}
              />
            )}
            {drawer === "history" && (
              <HistoryDrawer
                mapId={initial.id}
                revision={saved.revision}
                hasVisitors={saved.visibility === "public" || saved.activeKeyCount > 0}
                dirty={dirty}
                saving={saving}
                chosenPicture={saved.thumbnailChosen === true}
                onRestore={restore}
              />
            )}
          </Fieldset>
        </EditorDrawer>
      )}

      <ConfirmDialog
        open={kept.offer !== null && !kept.offer.own}
        // Closing it any other way starts from the saved map; undo brings the changes back.
        onOpenChange={(open) => {
          if (open || !kept.offer) return;
          const { draft: before } = kept.offer;
          history.change(() => before);
          history.change((current) => (current === before ? savedDraft : current));
          kept.settle();
        }}
        title="Go on with your changes?"
        confirmLabel="Go on"
        cancelLabel="Start from the saved map"
        onConfirm={() => {
          const before = kept.offer?.draft;
          if (before) history.change(() => before);
          kept.settle();
        }}
      >
        <p>
          You changed this map on{" "}
          {kept.offer && new Date(kept.offer.updatedAt).toLocaleString(undefined, FULL)} and didn't
          save it.
        </p>
        {kept.offer?.outdated && (
          <p className="mt-2">
            Someone saved the map since you began. If you go on and save, your version replaces
            theirs.
          </p>
        )}
      </ConfirmDialog>
      <ConfirmDialog
        open={grants !== null}
        onOpenChange={(open) => !open && !saving && setGrants(null)}
        title="Let these teams read the layers?"
        confirmLabel="Save and grant these layers"
        tone="danger"
        busy={saving}
        onConfirm={() => void save(true)}
      >
        <p>
          The map is shared with teams that can't read every layer on it. If you save it, their
          members read these layers whole:
        </p>
        <ul aria-label="Layers the save grants" className="mt-2 list-disc space-y-1 pl-5">
          {grants?.map((team) => (
            <li key={team.id}>
              {team.name} will read {team.layers.map((layer) => layer.title).join(", ")} through
              this map
            </li>
          ))}
        </ul>
      </ConfirmDialog>
      <ConfirmDialog
        open={conflict !== null}
        onOpenChange={(open) => !open && !reloading && setConflict(null)}
        title={
          conflict === "deleted"
            ? "Something on this map was deleted"
            : "Someone else saved this map"
        }
        confirmLabel="Reload"
        cancelLabel="Keep editing"
        tone="danger"
        busy={reloading}
        onConfirm={async () => {
          setReloading(true);
          try {
            await onReload();
          } catch (error) {
            toast.error(mapMessage(error), "The map could not be reloaded");
            setConflict(null);
            setReloading(false);
          }
        }}
      >
        {conflict === "deleted" ? (
          <p>
            A layer, style or basemap on this map was deleted meanwhile. Reload the map, or keep
            editing and remove or change what was deleted.
          </p>
        ) : (
          <p>
            Reload it to see their version. Your changes stay yours: after reloading you can go on
            with them, and then save them over theirs.
          </p>
        )}
      </ConfirmDialog>
      {(canAdminister || ownMap) && (
        <ShareDialog
          canAdminister={canAdminister}
          open={sharing}
          onOpenChange={setSharing}
          map={saved}
          draftSlug={draft.slug}
          withdrawOnly={withdrawable ? "locked" : saved.canEditWithoutClosed ? "closed" : null}
          // Anything else someone changed meanwhile must still conflict on Save.
          onMapChange={takeSharing}
        />
      )}
      {guardDialog}
    </div>
  );
}

/** A button on frosted glass lets some of it through. */
const ON_GLASS = "border-neutral-300/70! bg-surface/45! hover:bg-surface/80!";

/** Drawn smaller in its box than the other drawers' icons, so it gets a larger one. */
const AboutIcon: IconType = (props) => <LiaInfoSolid {...props} className="size-[1.375rem]" />;

/** One screen that the visitor's page can be shown as on, beside the editor's buttons. */
function ScreenToggle({
  value,
  label,
  children,
}: {
  value: string;
  label: string;
  children: ReactNode;
}) {
  return (
    <Tooltip label={label} side="bottom">
      <Toggle value={value} aria-label={label} className="size-8 justify-center p-0!">
        {children}
      </Toggle>
    </Tooltip>
  );
}

/** "Layers", or "Layers and About": the drawers with something to fix. */
const problemsIn = (drawers: readonly DrawerDef<string>[]) =>
  drawers
    .filter((item) => item.problem)
    .map((item) => item.label)
    .join(" and ");
