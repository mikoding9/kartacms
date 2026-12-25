/**
 * The map editor (/maps/:id): the map canvas and a side panel with the layers,
 * basemap, initial view and details. Changes stay in a draft until Save, which
 * sends the whole draft with the revision it started from (D-069). Non-admins
 * edit their own maps without Share, and open other people's public maps
 * read-only (D-085). Each successful Save also takes a thumbnail of the canvas
 * for the catalogue (D-123); that never holds up or fails the save.
 */

import type { Map as MapLibreMap } from "maplibre-gl";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LuCrosshair, LuMaximize, LuSave, LuShare2, LuUndo2 } from "react-icons/lu";
import useSWR, { useSWRConfig } from "swr";
import { Link } from "wouter";
import { ApiError, api } from "../api/client.ts";
import type { Basemap, KartaMap, Layer, MapLayerInput, Style, StyleLayer } from "../api/types.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { optionPicture } from "../basemaps/BasemapPicture.tsx";
import { MarkdownField } from "../fields/MarkdownInput.tsx";
import { SelectField } from "../layers/shared.tsx";
import { previewUrl, uploadThumbnail } from "../map/thumbnail.ts";
import { useMapImages } from "../map/useMapImages.ts";
import {
  Alert,
  Badge,
  Breadcrumbs,
  Button,
  ConfirmDialog,
  EmptyState,
  Fieldset,
  Spinner,
  TextField,
} from "../ui/index.tsx";
import { KeywordsField } from "../ui/KeywordsField.tsx";
import { toast } from "../ui/toast.tsx";
import { useUnsavedChangesGuard } from "../ui/useUnsavedChangesGuard.tsx";
import {
  basemapParam,
  basemapValue,
  describeView,
  draftFromMap,
  type MapDraft,
  mapStyleUrl,
  sameDraft,
  saveBody,
  unionExtent,
  validateDraft,
  withBasemapValue,
} from "./draft.ts";
import { layersOf } from "./items.ts";
import { drawnFilter } from "./layerFilter.ts";
import { layerNames, UNSEEN_LAYER } from "./layerNames.ts";
import type { MapCanvasController } from "./MapCanvas.tsx";
import { type LayerInfo, MapLayersPanel } from "./MapLayersPanel.tsx";
import { mapMessage } from "./messages.ts";
import type { OverlayLayerInput } from "./overlay.ts";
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

/** A filter the server refused, for as long as the draft keeps it (D-175). */
interface RefusedFilter {
  layerId: string;
  filter: MapLayerInput["filter"];
  reason: string;
}

function refusedFilter(error: unknown, layers: readonly MapLayerInput[]): RefusedFilter | null {
  if (!(error instanceof ApiError)) return null;
  if (error.code !== "invalid_filter" && error.code !== "filter_not_supported") return null;
  const { layerId, reason } = error.details;
  const layer = layers.find((item) => item.layerId === layerId);
  if (!layer) return null;
  return {
    layerId: layer.layerId,
    filter: layer.filter,
    reason: typeof reason === "string" ? reason : error.message,
  };
}

/** Save refusals that mean something the draft names was deleted since it was loaded. */
const DELETED_MEANWHILE = new Set(["style_not_found", "basemap_not_found", "layer_not_found"]);

export function MapEditorPage({ id }: { id: string }) {
  const user = useCurrentUser();
  const key = `/api/maps/${encodeURIComponent(id)}`;
  const { data, error, isLoading, mutate } = useSWR<{ map: KartaMap }, ApiError>(key);
  // Bumped by "Reload" after a conflict, to start a fresh editor on the latest map.
  const [generation, setGeneration] = useState(0);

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
      <Alert title="The map could not be loaded">{error?.message ?? "No data received."}</Alert>
    );
  } else {
    return (
      <MapEditor
        key={`${data.map.id}:${generation}`}
        initial={data.map}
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

function MapEditor({
  initial,
  canAdminister,
  canWithdraw,
  readOnly,
  ownMap,
  onSaved,
  onReload,
}: {
  initial: KartaMap;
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
  const { data: layersData } = useSWR<{ layers: Layer[] }, ApiError>("/api/layers");
  const { data: basemapsData } = useSWR<{ basemaps: Basemap[] }, ApiError>("/api/basemaps");
  const basemaps = basemapsData?.basemaps;
  const defaultBasemap = basemaps?.find((basemap) => basemap.isDefault);

  /** The map as the canvas first loaded it: the basemap override is relative to it. */
  const [baseline] = useState(initial);
  const [saved, setSaved] = useState(initial);
  const [draft, setDraft] = useState<MapDraft>(() => draftFromMap(initial));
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
  const [refused, setRefused] = useState<RefusedFilter | null>(null);
  /** The teams a save would open layers to, while the admin is asked about it. */
  const [grants, setGrants] = useState<TeamGrant[] | null>(null);
  const [reloading, setReloading] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [withdrawing, setWithdrawing] = useState(false);
  const { dialog: guardDialog } = useUnsavedChangesGuard(
    dirty,
    "The map has unsaved changes. They are lost if you leave.",
  );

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
  const getImage = useMapImages(canvasMap);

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

  /** What the server said of the filters that the draft still has. */
  const filterErrors = useMemo(() => {
    const errors: Record<string, string> = {};
    for (const { layerId, filter } of draftLayers) {
      if (!filter) continue;
      const before = saved.layers.find((item) => item.layerId === layerId);
      if (refused?.layerId === layerId && refused.filter === filter) {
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

  const styleUrl = mapStyleUrl(saved.slug, basemapParam(draft, baseline, defaultBasemap?.id));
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
    localThumbnail ?? (saved.visibility === "public" ? (saved.thumbnailUrl ?? null) : null);

  /** Uploads the picture taken at Save. Any failure only warns: the map is saved already. */
  async function saveThumbnail(mapId: string, shot: Promise<Blob>) {
    try {
      const image = await shot;
      const thumbnailUrl = await uploadThumbnail({ kind: "map", id: mapId }, image);
      setSaved((current) => (current.id === mapId ? { ...current, thumbnailUrl } : current));
      void globalMutate("/api/maps");
      setLocalThumbnail(previewUrl(image));
    } catch (error) {
      console.warn("The map's thumbnail was not saved.", error);
    }
  }

  const update = (change: Partial<MapDraft>) => {
    setDraft((current) => ({ ...current, ...change }));
  };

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
      void globalMutate("/api/maps");
      toast.success("The map is private.");
    } catch (error) {
      toast.error(mapMessage(error), "The map could not be made private");
    } finally {
      setWithdrawing(false);
    }
  }

  /** With `grantLayers`, teams the map is shared with also read its new layers through it. */
  async function save(grantLayers = false) {
    setSaving(true);
    setSlugTaken(null);
    // Taken now, while the canvas shows the draft; sent only once the save succeeds.
    const capture = controllerRef.current?.captureThumbnail;
    let shot: Promise<Blob> | null = null;
    if (typeof capture === "function") {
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
      setGrants(null);
      setSaved(result.map);
      setDraft(draftFromMap(result.map));
      onSaved(result.map);
      void globalMutate("/api/maps");
      toast.success("Saved.");
      if (shot) void saveThumbnail(result.map.id, shot);
    } catch (error) {
      const asked = teamGrants(error);
      setGrants(asked);
      if (asked) return;
      const filter = refusedFilter(error, draftLayers);
      setRefused(filter);
      if (filter) {
        const title = infoById.get(filter.layerId)?.title ?? UNSEEN_LAYER;
        toast.error(`${title}: ${filter.reason}`, "The map can't use this filter");
        return;
      }
      if (error instanceof ApiError && error.code === "map_changed") setConflict("changed");
      else if (error instanceof ApiError && DELETED_MEANWHILE.has(error.code))
        setConflict("deleted");
      else if (error instanceof ApiError && error.code === "map_slug_taken")
        setSlugTaken(error.message || "Another map uses this slug.");
      else toast.error(mapMessage(error), "The map could not be saved");
    } finally {
      setSaving(false);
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

  const basemapOptions = [
    {
      value: "",
      label: defaultBasemap ? `Instance default (${defaultBasemap.name})` : "Instance default",
      picture: optionPicture(defaultBasemap),
    },
    ...(basemaps ?? []).map((basemap) => ({
      value: basemap.id,
      label: basemap.name,
      picture: optionPicture(basemap),
    })),
    { value: "none", label: "None" },
  ];
  const viewChanged = JSON.stringify(draft.view) !== JSON.stringify(saved.view);

  return (
    <div className="flex h-full min-h-0 flex-col md:flex-row">
      <div className="h-80 min-h-0 md:h-auto md:flex-1">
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
            controllerRef={controllerRef}
            onMapReady={setCanvasMap}
            onStartingStyle={onStartingStyle}
          />
        </Suspense>
      </div>
      <aside
        aria-label="Map settings"
        className="flex min-h-0 w-full flex-col border-neutral-200 bg-surface md:w-[26rem] md:border-l"
      >
        <header className="border-b border-neutral-200 p-4">
          <Breadcrumbs
            items={[{ label: "Maps", href: "/maps" }, { label: draft.title || "Untitled map" }]}
          />
          <div className="flex items-start justify-between gap-2">
            <h1
              className="min-w-0 truncate text-lg font-semibold text-neutral-900"
              title={draft.title}
            >
              {draft.title || "Untitled map"}
            </h1>
            <div className="flex shrink-0 gap-1">
              {saved.visibility === "public" && <Badge tone="green">Public</Badge>}
              {dirty && <Badge tone="amber">Unsaved changes</Badge>}
            </div>
          </div>
          {readOnly ? (
            <div className="mt-2 space-y-3 text-sm text-neutral-600">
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
                    <LuShare2 className="size-4" aria-hidden />
                    Share
                  </Button>
                </div>
              )}
            </div>
          ) : (
            <div className="mt-3 flex gap-2">
              <Button
                variant="primary"
                busy={saving}
                disabled={!dirty || !valid || toRemove.length > 0}
                onClick={() => void save()}
              >
                {!saving && <LuSave className="size-4" aria-hidden />}
                Save
              </Button>
              <Button
                disabled={!dirty || saving}
                onClick={() => {
                  setDraft(savedDraft);
                  setSlugTaken(null);
                }}
              >
                <LuUndo2 className="size-4" aria-hidden />
                Discard
              </Button>
              {(canAdminister || ownMap) && (
                <Button className="ml-auto" onClick={() => setSharing(true)}>
                  <LuShare2 className="size-4" aria-hidden />
                  Share
                </Button>
              )}
            </div>
          )}
          {toRemove.length > 0 && (
            <div className="mt-3">
              <Alert tone="warning">
                Visitors no longer see {layerNames(toRemove)}; remove{" "}
                {toRemove.length === 1 ? "it" : "them"} to save.
              </Alert>
            </div>
          )}
          {!valid && dirty && (
            <p className="mt-2 text-xs text-red-600">Fix what is marked below to save.</p>
          )}
        </header>
        {/* A disabled fieldset turns the native controls of a read-only map off at once;
            Base UI controls are told (D-140). */}
        <Fieldset
          disabled={readOnly}
          aria-label={readOnly ? "Map settings (read-only)" : undefined}
          className="min-h-0 min-w-0 flex-1 space-y-6 overflow-y-auto p-4"
        >
          <MapLayersPanel
            disabled={readOnly}
            items={draft.items}
            infoById={infoById}
            closedIds={closedIds}
            saveOpens={!readOnly && !saved.canEditWithoutClosed}
            allLayers={layersData?.layers}
            onChange={(items) => update({ items })}
            groupErrors={errors.groups}
            filterErrors={filterErrors}
            onStyles={onStyles}
            startingStyles={startingStyles}
            getImage={getImage}
            onZoomTo={(layerId) => {
              const extent = unionExtent([{ extent: infoById.get(layerId)?.extent ?? null }]);
              if (extent) controllerRef.current?.fitExtent(extent);
            }}
          />

          <section aria-labelledby="map-basemap-heading" className="space-y-2">
            <h2 id="map-basemap-heading" className="text-sm font-semibold text-neutral-900">
              Basemap
            </h2>
            <SelectField
              label="Basemap"
              disabled={readOnly}
              value={basemapValue(draft)}
              options={basemapOptions}
              onChange={(event) =>
                setDraft((current) => withBasemapValue(current, event.target.value))
              }
            />
          </section>

          <section aria-labelledby="map-view-heading" className="space-y-2">
            <h2 id="map-view-heading" className="text-sm font-semibold text-neutral-900">
              Initial view
            </h2>
            <p className="text-sm text-neutral-700" data-testid="map-view">
              {describeView(draft.view)}
            </p>
            {viewChanged && (
              <p className="text-xs text-neutral-500">Saved: {describeView(saved.view)}</p>
            )}
            <div className="flex flex-wrap gap-2">
              <Button
                onClick={() => {
                  const view = controllerRef.current?.getView();
                  if (view) update({ view });
                }}
              >
                <LuCrosshair className="size-4" aria-hidden />
                Use current view
              </Button>
              <Button onClick={fitToLayers}>
                <LuMaximize className="size-4" aria-hidden />
                Fit to layers
              </Button>
            </div>
            <p className="text-xs text-neutral-500">
              Viewers open the map at this view. “Fit to layers” follows the layers’ extent as it
              changes.
            </p>
          </section>

          <section aria-labelledby="map-details-heading" className="space-y-3">
            <h2 id="map-details-heading" className="text-sm font-semibold text-neutral-900">
              Details
            </h2>
            <TextField
              label="Title"
              value={draft.title}
              maxLength={200}
              error={errors.title}
              onChange={(event) => update({ title: event.target.value })}
            />
            <TextField
              label="Slug"
              value={draft.slug}
              maxLength={100}
              spellCheck={false}
              className="font-mono"
              error={errors.slug ?? slugTaken ?? undefined}
              description={
                draft.slug.trim() !== saved.slug
                  ? `Links with the old slug (${saved.slug}) stop working once you save. There are no redirects.`
                  : "Part of the map's address, e.g. its style URL."
              }
              onChange={(event) => {
                setSlugTaken(null);
                update({ slug: event.target.value });
              }}
            />
            <MarkdownField
              label="Description"
              description="You can use Markdown, e.g. **bold**, lists and links. Lists of maps show the first line."
              value={draft.description}
              error={errors.description}
              disabled={readOnly}
              onChange={(description) => update({ description })}
            />
            <KeywordsField
              value={draft.keywords}
              disabled={readOnly}
              description="Help people find the map in the catalogue. Press Enter or type a comma after each."
              onChange={(keywords) => update({ keywords })}
            />
            {(thumbnail || !readOnly) && (
              <div className="space-y-1">
                <p className="text-sm font-medium text-neutral-800">Thumbnail</p>
                {thumbnail && (
                  <img
                    src={thumbnail}
                    alt="Thumbnail of the map"
                    className="aspect-[16/10] w-40 rounded-md border border-neutral-200 object-cover"
                  />
                )}
                {!readOnly && (
                  <p className="text-xs text-neutral-500">
                    Taken from the map each time you save. The catalogue shows it while the map is
                    public.
                  </p>
                )}
              </div>
            )}
          </section>
        </Fieldset>
      </aside>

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
            A layer, style or basemap on this map was deleted meanwhile. Reload the map (your
            changes are lost), or keep editing and remove or change what was deleted.
          </p>
        ) : (
          <p>
            Someone else saved this map. Reload it (your changes are lost) or keep editing. Your
            changes cannot be saved over theirs.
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
