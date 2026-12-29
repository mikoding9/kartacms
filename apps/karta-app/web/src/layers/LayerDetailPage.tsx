import {
  type FormEvent,
  lazy,
  type ReactNode,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  LuCheck,
  LuCopy,
  LuDownload,
  LuHammer,
  LuImage,
  LuMap,
  LuRefreshCw,
  LuTrash2,
} from "react-icons/lu";
import useSWR, { useSWRConfig } from "swr";
import { Link, useLocation } from "wouter";
import { ListingField } from "../access/ListingField.tsx";
import { ApiError, api, NO_DATA } from "../api/client.ts";
import type {
  CurrentUser,
  Job,
  KartaMap,
  Layer,
  LayerBuilds,
  LayerMaps,
  LayerUpdate,
  MapRef,
  RefreshedColumns,
  RowRuleDrop,
  Style,
  UploadDetail,
} from "../api/types.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { ExportButton } from "../exports/ExportButton.tsx";
import { layerExportable } from "../exports/formats.ts";
import { fieldViews } from "../fields/layerFields.ts";
import { MarkdownField } from "../fields/MarkdownInput.tsx";
import { captureErrorMessage, previewUrl, uploadThumbnail } from "../map/thumbnail.ts";
import { PermissionsTab } from "../permissions/PermissionsTab.tsx";
import { useRowRulesConfirm } from "../permissions/RowRulesDialog.tsx";
import { RasterFileSection, RasterProcessingSection } from "../raster/RasterSections.tsx";
import { isDataRaster, isUploadedRaster, KIND_LABEL, rasterKind } from "../raster/raster.ts";
import { MadeFromSection } from "../recipes/MadeFromSection.tsx";
import { MadeLayersNotice, MadeLayersSection } from "../recipes/MadeLayersSection.tsx";
import { StylesTab } from "../styles/StylesTab.tsx";
import { DataSourceSection, isReplaceable } from "./DataSourceSection.tsx";
import { DataTab } from "./DataTab.tsx";
import { DeleteUploadOption, useLayerUpload } from "./DeleteUploadOption.tsx";
import { FeatureSettingsSection } from "./FeatureSettingsSection.tsx";
import { FieldsSection, hasOwnFields } from "./FieldsSection.tsx";
import { useFieldChanges, useFollowFieldChanges } from "./fieldChanges.ts";
import { LargeLayerHint } from "./LargeLayerHint.tsx";
import { buildsKey, PublishingTab } from "./PublishingTab.tsx";
import { ProxySection, RemoteSourceSection } from "./RemoteSections.tsx";
import { columnsSummary, useDroppedColumnsConfirm } from "./refreshColumns.tsx";
import { isRemote } from "./remote.ts";
import { ScheduleSection } from "./ScheduleSection.tsx";
import { isSchedulable } from "./schedule.ts";

// MapLibre is most of the bundle: load it only where a map is shown.
const LayerMap = lazy(() =>
  import("../map/LayerMap.tsx").then((module) => ({ default: module.LayerMap })),
);

import { APP_NAME } from "../brand/name.ts";
import { isMapsList } from "../maps/list.ts";
import { MapLinks } from "../maps/MapLinks.tsx";
import {
  Alert,
  Badge,
  Button,
  ConfirmDialog,
  type Crumb,
  EmptyState,
  IconButton,
  Input,
  PageHeader,
  PageTabs,
  Radio,
  RadioGroup,
  Saving,
  Spinner,
  TextField,
  Tooltip,
} from "../ui/index.tsx";
import { KeywordsField, sameKeywords } from "../ui/KeywordsField.tsx";
import { toast } from "../ui/toast.tsx";
import { useUnsavedChangesGuard } from "../ui/useUnsavedChangesGuard.tsx";
import { keptFor, useStorage } from "../uploads/storage.tsx";
import { UploadDeleteError } from "../uploads/uploadInUse.tsx";
import { inUseText, KEY_REPEATS, type KeyCheck, layerMessage, layerRefusal } from "./messages.ts";
import {
  Card,
  cx,
  formatGeometry,
  isDeletable,
  ModeBadge,
  RemoteBadges,
  RowsLimitedBadge,
  sourceName,
  usePatchLayer,
  useStoreLayer,
  VisibilityBadge,
} from "./shared.tsx";

export type LayerTab = "overview" | "data" | "fields" | "styles" | "publishing" | "permissions";

/** A layer read from a table (registered or uploaded) has rows to show and serve as features. */
const hasFeatures = (layer: Layer) => layer.kind === "vector" && layer.sourceType !== "remote";

/** Its fields can be named and set up, by whoever manages it. */
const hasFieldsTab = (layer: Layer) => layer.canManage && hasFeatures(layer);

/**
 * One layer, in tabs (D-198): Overview (what it is and where it comes from: preview,
 * metadata, visibility, source and links) at /layers/:id, Data (the rows, D-090, and
 * what goes with changing them) at /layers/:id/data (feature layers), Fields (names,
 * popup, feature settings) at /layers/:id/fields for whoever manages a feature layer,
 * Styles at /layers/:id/styles[/:styleId] (vector layers), Publishing (mode, maximum
 * age, cache, builds, zoom range) at
 * /layers/:id/publishing and Permissions (teams and row rules) at
 * /layers/:id/permissions, for admins. Whoever manages the layer (D-169) changes the
 * rest; others see the overview, data and styles, read-only (D-085).
 * An uploaded raster has Overview, Styles and Permissions: it is always published
 * and is reprocessed from its Overview (D-105).
 */
export function LayerDetailPage({
  id,
  tab = "overview",
  styleId,
}: {
  id: string;
  tab?: LayerTab;
  styleId?: string | undefined;
}) {
  const { data, error, isLoading } = useSWR<{ layer: Layer }, ApiError>(
    `/api/layers/${encodeURIComponent(id)}`,
  );

  if (isLoading) {
    return (
      <div className="flex justify-center py-12">
        <Spinner label="Loading layer" />
      </div>
    );
  }
  if (error?.status === 404) {
    return (
      <EmptyState
        title="Layer not found"
        action={
          <Link href="/layers" className="text-sm text-link hover:underline">
            Back to layers
          </Link>
        }
      >
        It may have been deleted, or the link is wrong.
      </EmptyState>
    );
  }
  if (error || !data) {
    return <Alert title="The layer could not be loaded">{error?.message ?? NO_DATA}</Alert>;
  }
  // Keyed, so that a dialog open on one layer never carries over to another.
  return <LayerDetail key={data.layer.id} layer={data.layer} tab={tab} styleId={styleId} />;
}

function LayerDetail({
  layer,
  tab,
  styleId,
}: {
  layer: Layer;
  tab: LayerTab;
  styleId?: string | undefined;
}) {
  const user = useCurrentUser();
  const canAdminister = can(user, "administer");
  const { canManage } = layer;
  // Remote layers and uploaded rasters have styles of either kind.
  const hasStyles = layer.kind === "vector" || isRemote(layer) || isUploadedRaster(layer);
  const hasPublishing = canManage && !isRemote(layer) && layer.kind === "vector";
  // The styles list is shared with the Styles tab (one request): it names the open style.
  const { data: stylesData } = useSWR<{ styles: Style[] }, ApiError>(
    tab === "styles" && hasStyles ? `/api/layers/${layer.id}/styles` : null,
  );
  // On every tab, so that the page catches up when a field change ends (D-178).
  useFollowFieldChanges(layer, hasOwnFields(layer));
  const breadcrumbs = layerBreadcrumbs(layer, tab, styleId, stylesData?.styles);
  return (
    <div>
      <LayerHeader layer={layer} canAdminister={canAdminister} breadcrumbs={breadcrumbs} />
      {!canManage && (
        <div className="mb-4">
          <Alert tone="info">
            {readOnlyText(layer, user)}
            {layer.access === "rows" && " Your teams read only some rows of this layer."}
          </Alert>
        </div>
      )}
      <LayerTabs layer={layer} tab={tab} canAdminister={canAdminister} />
      {tab === "data" && hasFeatures(layer) ? (
        <DataTab layer={layer} canManage={canManage} />
      ) : tab === "fields" && hasFieldsTab(layer) ? (
        <div className="space-y-6">
          <FieldsSection key={`fields-${layer.id}`} layer={layer} />
          <FeatureSettingsSection key={`features-${layer.id}`} layer={layer} />
        </div>
      ) : tab === "styles" && hasStyles ? (
        <AfterFieldChange layerId={layer.id}>
          <StylesTab layer={layer} canManage={canManage} styleId={styleId} />
        </AfterFieldChange>
      ) : tab === "publishing" && hasPublishing ? (
        <PublishingTab layer={layer} canManage={canManage} />
      ) : tab === "permissions" && canAdminister ? (
        <PermissionsTab layer={layer} />
      ) : (
        <LayerOverview layer={layer} canAdminister={canAdminister} />
      )}
    </div>
  );
}

/**
 * Waits for a field change that is running when the tab opens: a style opened before
 * a rename and saved after it would bring the old name back. One that starts while
 * the tab is open takes nothing away.
 */
function AfterFieldChange({ layerId, children }: { layerId: string; children: ReactNode }) {
  const { job } = useFieldChanges(layerId);
  const [waiting, setWaiting] = useState(job !== null);
  if (waiting && !job) setWaiting(false);
  if (!waiting) return children;
  return (
    <Alert tone="info">
      A field of this layer is being changed. The styles open when that is done.
    </Alert>
  );
}

/** Why someone who can't manage the layer can't change it (D-169), in words that fit them. */
function readOnlyText(layer: Layer, user: CurrentUser): string {
  const why = can(user, "manage_layers")
    ? user.teams.length === 0
      ? "You're not in a team yet, so you can't change this layer."
      : "None of your teams manages this layer, so you can't change it."
    : "Only admins and the publishers of a team that manages this layer can change it.";
  return layer.canEdit === true ? `${why} You can edit its features under Data.` : why;
}

const TAB_LABEL: Record<LayerTab, string> = {
  overview: "Overview",
  data: "Data",
  fields: "Fields",
  styles: "Styles",
  publishing: "Publishing",
  permissions: "Permissions",
};

/** Layers › <layer> › <tab> › <style> (D-145); the overview ends at the layer. */
function layerBreadcrumbs(
  layer: Layer,
  tab: LayerTab,
  styleId: string | undefined,
  styles: Style[] | undefined,
): Crumb[] {
  const trail: Crumb[] = [{ label: "Layers", href: "/layers" }];
  if (tab === "overview") return [...trail, { label: layer.title }];
  trail.push({ label: layer.title, href: `/layers/${layer.id}` });
  if (tab !== "styles" || !styles) return [...trail, { label: TAB_LABEL[tab] }];
  const style = styleId
    ? styles.find((item) => item.id === styleId)
    : (styles.find((item) => item.isDefault) ?? styles[0]);
  if (!style) return [...trail, { label: "Styles" }];
  return [...trail, { label: "Styles", href: `/layers/${layer.id}/styles` }, { label: style.name }];
}

function LayerTabs({
  layer,
  tab,
  canAdminister,
}: {
  layer: Layer;
  tab: LayerTab;
  canAdminister: boolean;
}) {
  const tabs: { value: LayerTab; label: string; href: string }[] = [
    { value: "overview", label: "Overview", href: `/layers/${layer.id}` },
    ...(hasFeatures(layer)
      ? [{ value: "data" as const, label: "Data", href: `/layers/${layer.id}/data` }]
      : []),
    ...(hasFieldsTab(layer)
      ? [{ value: "fields" as const, label: "Fields", href: `/layers/${layer.id}/fields` }]
      : []),
    ...(layer.kind === "vector" || isRemote(layer) || isUploadedRaster(layer)
      ? [{ value: "styles" as const, label: "Styles", href: `/layers/${layer.id}/styles` }]
      : []),
    // Remote layers have nothing to publish or cache (D-091); rasters are always published (D-105).
    ...(layer.canManage && !isRemote(layer) && layer.kind === "vector"
      ? [
          {
            value: "publishing" as const,
            label: "Publishing",
            href: `/layers/${layer.id}/publishing`,
          },
        ]
      : []),
    ...(canAdminister
      ? [
          {
            value: "permissions" as const,
            label: "Permissions",
            href: `/layers/${layer.id}/permissions`,
          },
        ]
      : []),
  ];
  const current = tabs.some((item) => item.value === tab) ? tab : "overview";
  return <PageTabs label="Layer sections" tabs={tabs} current={current} />;
}

function LayerOverview({ layer, canAdminister }: { layer: Layer; canAdminister: boolean }) {
  const { canManage } = layer;
  const remote = isRemote(layer);
  const raster = isUploadedRaster(layer);
  const captureRef = useRef<(() => Promise<Blob>) | null>(null);
  const fields = useMemo(() => fieldViews(layer), [layer]);
  // The map's style names the fields: a new map once one has changed.
  const { version } = useFieldChanges(layer.id);
  return (
    <div>
      {/* Above the map it explains: a large live layer's map may stay empty. */}
      <div className="mb-4 empty:hidden">
        <LargeLayerHint layer={layer} whoIsSaid={!canManage} />
      </div>
      <div
        className={cx(
          "h-[28rem] overflow-hidden rounded-lg border border-neutral-200 bg-surface",
          canManage ? "mb-2" : "mb-6",
        )}
      >
        <Suspense
          fallback={
            <div className="flex h-full items-center justify-center">
              <Spinner label="Loading map" />
            </div>
          }
        >
          <LayerMap
            key={version}
            slug={layer.slug}
            valueEncoding={isDataRaster(layer) ? (layer.build?.encoding ?? undefined) : undefined}
            captureRef={captureRef}
            fields={fields}
            popupTitle={layer.popupTitle ?? null}
          />
        </Suspense>
      </div>
      {canManage && (
        <ThumbnailBar key={`thumbnail-${layer.id}`} layer={layer} captureRef={captureRef} />
      )}
      <div className="grid gap-6 lg:grid-cols-2">
        <div className="space-y-6">
          <DetailsSection key={`details-${layer.id}`} layer={layer} canManage={canManage} />
          <VisibilitySection layer={layer} />
        </div>
        <div className="space-y-6">
          {layer.hasRecipe && <MadeFromSection key={`made-from-${layer.id}`} layer={layer} />}
          {canManage && isReplaceable(layer) && (
            <DataSourceSection key={`data-source-${layer.id}`} layer={layer} />
          )}
          {canManage && isSchedulable(layer) && !layer.hasRecipe && (
            <ScheduleSection key={`schedule-${layer.id}`} layer={layer} />
          )}
          {hasFeatures(layer) && <MadeLayersSection key={`made-${layer.id}`} layer={layer} />}
          {remote ? (
            <>
              <RemoteSourceSection layer={layer} canAdminister={canAdminister} />
              {canAdminister && <ProxySection layer={layer} />}
            </>
          ) : raster ? (
            <>
              <RasterProcessingSection layer={layer} canManage={canManage} />
              <RasterFileSection layer={layer} />
            </>
          ) : (
            <SourceSection layer={layer} />
          )}
          <LinksSection layer={layer} />
        </div>
      </div>
    </div>
  );
}

/** A view's key that repeats shows the wrong feature: said after each refresh, which went on. */
function warnOfKey({ layer, keyCheck }: RefreshAnswer) {
  if (keyCheck === "repeats") toast.warning(KEY_REPEATS(layer.primaryKey ?? ""));
}

interface RefreshAnswer {
  layer: Layer;
  columns: RefreshedColumns | null;
  keyCheck: KeyCheck | null;
}

function LayerHeader({
  layer,
  canAdminister,
  breadcrumbs,
}: {
  layer: Layer;
  canAdminister: boolean;
  breadcrumbs: Crumb[];
}) {
  const [, navigate] = useLocation();
  const { mutate } = useSWRConfig();
  const storeLayer = useStoreLayer();
  const [refreshing, setRefreshing] = useState(false);
  const { canManage } = layer;
  const deletable = isDeletable(layer, canAdminister);
  const published = layer.mode === "published";
  const remote = isRemote(layer);
  const raster = isUploadedRaster(layer);
  const kind = rasterKind(layer);
  // Maps take vector, remote and raster layers (D-095, D-105).
  const mappable = layer.kind === "vector" || remote || raster;
  const exportable = layerExportable(layer, canManage);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<unknown>(null);
  // An upload layer's file goes with it (D-258), unless another layer uses it or the
  // person keeps it. The kept file's id, not a yes or no: when the layer's data is
  // replaced meanwhile, the dialog names the new file and asks about that one.
  const [keptUpload, setKeptUpload] = useState<string | null>(null);
  const file = useLayerUpload(layer, confirmDelete);
  const { storage } = useStorage(confirmDelete);
  const ticked = file.upload !== undefined && keptUpload !== file.upload.id;
  const fileToDelete = ticked && file.others.length === 0 ? file.upload : undefined;
  const [creatingMap, setCreatingMap] = useState(false);
  // Publishing again removes row rules (D-086); a published layer has none, but ask if it does.
  const rowRules = useRowRulesConfirm(layer.id, "publish");
  // Refresh reads the table's columns again; a gone column a rule uses asks first (D-132).
  const droppedColumns = useDroppedColumnsConfirm();
  // The maps the layer is on, named in the delete dialog (D-068).
  const { data: mapsData, error: mapsError } = useSWR<LayerMaps, ApiError>(
    confirmDelete ? `/api/layers/${layer.id}/maps` : null,
  );

  async function newMap() {
    setCreatingMap(true);
    try {
      const result = await api<{ map: KartaMap }>("/api/maps", {
        method: "POST",
        body: { title: layer.title, layerIds: [layer.id] },
      });
      void mutate(isMapsList);
      navigate(`/maps/${result.map.id}`);
    } catch (error) {
      toast.error(layerMessage(error));
      setCreatingMap(false);
    }
  }

  /** POST refresh; a 409 for gone columns opens the dialog, whose Confirm calls `then` again. */
  async function postRefresh(allowDroppedColumns = false): Promise<RefreshAnswer> {
    return api<RefreshAnswer>(`/api/layers/${layer.id}/refresh`, {
      method: "POST",
      body: allowDroppedColumns ? { allowDroppedColumns: true } : {},
    });
  }

  async function refresh(allowDroppedColumns = false) {
    setRefreshing(true);
    try {
      const result = await postRefresh(allowDroppedColumns);
      await storeLayer(result.layer);
      const changed = columnsSummary(result.columns);
      const revisionText =
        result.layer.mode === "cached"
          ? `Refreshed. The layer is now at revision ${result.layer.revision}; cached tiles are drawn again when they are next requested.`
          : `Refreshed. The layer is now at revision ${result.layer.revision}; clients will fetch fresh tiles.`;
      toast.success(changed ? `${revisionText} ${changed}` : revisionText);
      warnOfKey(result);
      // A cached layer's old tiles are purged: let the Publishing tab's cache section catch up.
      if (result.layer.mode === "cached") void mutate(`/api/layers/${layer.id}/cache`);
      if (result.columns?.removedPermissions.length) {
        void mutate(`/api/layers/${layer.id}/permissions`);
      }
    } catch (error) {
      if (droppedColumns.intercept(error, () => refresh(true))) return;
      toast.error(layerMessage(error));
    } finally {
      setRefreshing(false);
    }
  }

  /** A published layer's Refresh: publish again with the current build's maximum zoom (D-078). */
  async function rebuild(drop: RowRuleDrop = {}, allowDroppedColumns = false) {
    setRefreshing(true);
    try {
      // The build reads the columns the layer records: capture them first (D-132).
      const refreshed = await postRefresh(allowDroppedColumns);
      await storeLayer(refreshed.layer);
      const changed = columnsSummary(refreshed.columns);
      warnOfKey(refreshed);
      const builds = await api<LayerBuilds>(buildsKey(layer.id));
      const current = builds.builds.find((build) => build.id === builds.currentBuildId);
      const result = await api<{ job: Job }>(`/api/layers/${layer.id}/publish`, {
        method: "POST",
        body: current ? { maxZoom: current.maxZoom, ...drop } : { ...drop },
      });
      // The Publishing tab shows the build and polls it.
      void mutate(buildsKey(layer.id), { ...builds, activeJob: result.job }, { revalidate: false });
      toast.success(
        <>
          Rebuild started. The layer serves the current file until the new one is ready.{" "}
          {changed && <>{changed} </>}
          <Link href={`/jobs/${result.job.id}`} className="underline">
            Open the job
          </Link>
        </>,
      );
    } catch (error) {
      if (rowRules.intercept(error, (d) => rebuild(d, allowDroppedColumns))) return;
      if (droppedColumns.intercept(error, () => rebuild(drop, true))) return;
      toast.error(layerMessage(error));
    } finally {
      setRefreshing(false);
    }
  }

  /** Reads the layer again for the delete dialog. A failure changes nothing: the server checks. */
  async function reloadLayer() {
    try {
      const result = await api<{ layer: Layer }>(`/api/layers/${layer.id}`);
      await storeLayer(result.layer);
    } catch {
      // Not through SWR, whose error would replace the page and its dialog.
    }
  }

  async function remove() {
    setDeleting(true);
    setDeleteError(null);
    try {
      const result = await api<{ uploadDeleted: boolean | null }>(
        `/api/layers/${layer.id}${fileToDelete ? `?deleteUpload=${encodeURIComponent(fileToDelete.id)}` : ""}`,
        { method: "DELETE" },
      );
      await mutate(
        "/api/layers",
        (current: { layers: Layer[] } | undefined) =>
          current ? { layers: current.layers.filter((item) => item.id !== layer.id) } : current,
        { revalidate: false },
      );
      if (fileToDelete) {
        const { id, filename } = fileToDelete;
        if (result.uploadDeleted) {
          toast.success(`${layer.title} and its file ${filename} were deleted.`);
        } else {
          toast.warning(
            <>
              The uploaded file could not be deleted and was kept.{" "}
              <Link href={`/files/uploads/${id}`} className="underline">
                Open {filename}
              </Link>
            </>,
            `${layer.title} was deleted`,
          );
        }
      }
      setConfirmDelete(false);
      navigate("/layers");
    } catch (error) {
      setDeleteError(error);
      setDeleting(false);
      // The data may have been replaced, or another layer may use the file by now:
      // the dialog then names the current file, or the other layers.
      if (fileToDelete) {
        file.reload();
        void reloadLayer();
      }
    }
  }

  const fileText = file.loading
    ? ""
    : fileToDelete
      ? "The uploaded file is deleted too."
      : file.others.length > 0
        ? "The uploaded file stays: another layer uses it."
        : keptFor(storage)
          ? `The uploaded file stays in Files › Uploads for ${keptFor(storage)}.`
          : "The uploaded file stays in Files › Uploads.";
  // Last in its paragraph, and its room is held while the file is looked up: the dialog
  // must not grow under the pointer when the answer comes.
  const fileNote = file.loading ? (
    <span className="invisible" aria-hidden>
      The uploaded file is deleted too.
    </span>
  ) : (
    fileText
  );

  return (
    <>
      <PageHeader
        title={layer.title}
        breadcrumbs={breadcrumbs}
        badges={
          <>
            <VisibilityBadge visibility={layer.visibility} />
            {!remote && !raster && <ModeBadge mode={layer.mode} />}
            {raster && <Badge tone="blue">Raster</Badge>}
            {raster && kind && <Badge>{KIND_LABEL[kind]}</Badge>}
            {layer.access === "rows" && <RowsLimitedBadge />}
            {remote && <RemoteBadges layer={layer} />}
            {!remote && <Badge>rev {layer.revision}</Badge>}
          </>
        }
        description={
          <span className="text-xs text-neutral-500">
            <span className="font-mono">{layer.slug}</span>
            {layer.managedBy.length > 0 &&
              ` · Managed by ${layer.managedBy.map((team) => team.name).join(", ")}`}
          </span>
        }
        menu={
          deletable
            ? [
                {
                  label: "Delete layer",
                  danger: true,
                  icon: <LuTrash2 className="size-4" aria-hidden />,
                  onSelect: () => {
                    setDeleteError(null);
                    setKeptUpload(null);
                    setConfirmDelete(true);
                    if (layer.sourceType === "upload") void reloadLayer();
                  },
                },
              ]
            : undefined
        }
        actions={
          canManage ? (
            <>
              {exportable && <ExportButton layer={layer} />}
              {mappable && (
                <Button onClick={newMap} busy={creatingMap}>
                  {!creatingMap && <LuMap className="size-4" aria-hidden />}
                  New map with this layer
                </Button>
              )}
              {/* Refresh is for data changed outside: a recipe's layer has none (D-253). */}
              {remote || raster || (layer.hasRecipe && !published) ? null : published ? (
                <Tooltip label="Builds the published file again from the data.">
                  <Button
                    onClick={() => void rebuild()}
                    busy={refreshing}
                    aria-describedby="layer-refresh-help"
                  >
                    {!refreshing && <LuHammer className="size-4" aria-hidden />}
                    Rebuild
                  </Button>
                </Tooltip>
              ) : (
                <Tooltip
                  label={`Use after the data or its columns changed outside ${APP_NAME}: reads the columns again and bumps the revision so clients refetch.`}
                >
                  <Button
                    onClick={() => void refresh()}
                    busy={refreshing}
                    aria-describedby="layer-refresh-help"
                  >
                    {!refreshing && <LuRefreshCw className="size-4" aria-hidden />}
                    Refresh
                  </Button>
                </Tooltip>
              )}
            </>
          ) : mappable || exportable ? (
            <>
              {exportable && <ExportButton layer={layer} />}
              {mappable && (
                <Button onClick={newMap} busy={creatingMap}>
                  {!creatingMap && <LuMap className="size-4" aria-hidden />}
                  New map with this layer
                </Button>
              )}
            </>
          ) : undefined
        }
      />
      {canManage &&
        !remote &&
        !raster &&
        !layer.hasRecipe &&
        (published ? (
          <p id="layer-refresh-help" className="-mt-4 mb-4 text-xs text-neutral-500">
            Edits made outside {APP_NAME}, and columns added to the table, show after a rebuild.
          </p>
        ) : (
          <p id="layer-refresh-help" className="-mt-4 mb-4 text-xs text-neutral-500">
            Refresh after the data or its columns changed outside {APP_NAME}: it reads the columns
            again and bumps the revision so clients and caches fetch fresh tiles.
            {layer.mode === "cached" &&
              " Cached tiles are drawn again when they are next requested."}
          </p>
        ))}
      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={(open) => !deleting && setConfirmDelete(open)}
        title={`Delete “${layer.title}”?`}
        confirmLabel="Delete layer"
        tone="danger"
        busy={deleting}
        // Until the file is known, the dialog can't say whether it goes.
        confirmDisabled={file.loading}
        focusCancel
        onConfirm={remove}
      >
        {remote ? (
          <p>
            The layer, its styles and its settings are removed from {APP_NAME}. The remote server is
            not touched.
          </p>
        ) : raster ? (
          <p>
            The layer, its styles and its tiles are removed from {APP_NAME}. This cannot be undone.{" "}
            {fileNote}
          </p>
        ) : layer.sourceType === "upload" && layer.uploadId === null ? (
          <p>
            The layer, its styles and its settings are removed from {APP_NAME}, and its data table{" "}
            <span className="font-mono">{sourceName(layer)}</span> is dropped too. This cannot be
            undone.
          </p>
        ) : layer.sourceType === "upload" ? (
          <p>
            The layer, its styles and its settings are removed from {APP_NAME}, and the data table{" "}
            <span className="font-mono">{sourceName(layer)}</span> loaded from the uploaded file is
            dropped too. This cannot be undone. {fileNote}
          </p>
        ) : (
          <p>
            The layer, its styles and its settings are removed from {APP_NAME}. The table{" "}
            <span className="font-mono">{sourceName(layer)}</span> itself is not touched.
          </p>
        )}
        <LayerMapsNotice
          data={mapsData}
          failed={mapsError !== undefined}
          canAdminister={canAdminister}
        />
        {hasFeatures(layer) && <MadeLayersNotice layerId={layer.id} />}
        {layer.sourceType === "upload" && (
          <DeleteUploadOption
            file={file}
            checked={ticked}
            onCheckedChange={(next) => setKeptUpload(next ? null : (file.upload?.id ?? null))}
            disabled={deleting}
            storage={storage}
          />
        )}
        {deleteError !== null && (
          <div className="mt-3">
            <Alert>{layerRefusal(deleteError) ?? <UploadDeleteError error={deleteError} />}</Alert>
          </div>
        )}
      </ConfirmDialog>
      {rowRules.dialog}
      {droppedColumns.dialog}
    </>
  );
}

/** The maps a layer is on, in its delete dialog: deleting removes it from them. */
function LayerMapsNotice({
  data,
  failed,
  canAdminister,
}: {
  data: LayerMaps | undefined;
  failed: boolean;
  canAdminister: boolean;
}) {
  // Other people's maps hold a publisher back, those they can't open included. So does a
  // row rule, which they aren't told of.
  const blocking = data ? data.otherMaps + data.maps.filter((map) => map.blocksDelete).length : 0;
  const others = !canAdminister && (
    <p className="mt-3">
      {blocking > 0
        ? inUseText(blocking)
        : data
          ? "If a team has a row rule on the layer, only an admin can delete it."
          : "If someone else's map uses the layer, or a team has a row rule on it, only an admin can delete it."}
    </p>
  );
  if (failed) {
    return (
      <>
        <p className="mt-3">Deleting also removes the layer from any map that shows it.</p>
        {others}
      </>
    );
  }
  if (data === undefined) {
    return (
      <p className="mt-3 flex items-center gap-2">
        <Spinner className="size-4 text-neutral-400" /> Looking for maps that use it…
      </p>
    );
  }
  const { maps } = data;
  if (maps.length === 0) return others || <p className="mt-3">No map uses this layer.</p>;
  return (
    <div className="mt-3">
      <p>
        {maps.length === 1
          ? "It is removed from this map:"
          : `It is removed from these ${maps.length} maps:`}
      </p>
      <ul aria-label="Maps using this layer" className="mt-1 list-disc pl-5">
        {maps.map((map) => (
          <li key={map.id}>
            <Link href={`/maps/${map.id}`} className="text-link hover:underline">
              {map.title}
            </Link>
          </li>
        ))}
      </ul>
      {others}
    </div>
  );
}

/** PATCH a layer and update the caches; returns an error message or null. */
function ThumbnailBar({
  layer,
  captureRef,
}: {
  layer: Layer;
  captureRef: { current: (() => Promise<Blob>) | null };
}) {
  const storeLayer = useStoreLayer();
  const [busy, setBusy] = useState(false);
  const [local, setLocal] = useState<string | null>(null);
  useEffect(
    () => () => {
      if (local) URL.revokeObjectURL(local);
    },
    [local],
  );
  const shown = local ?? (layer.visibility === "public" ? (layer.thumbnailUrl ?? null) : null);

  async function take() {
    setBusy(true);
    try {
      const capture = captureRef.current;
      if (!capture) throw new Error("The map is not ready.");
      const image = await capture();
      const thumbnailUrl = await uploadThumbnail({ kind: "layer", id: layer.id }, image);
      await storeLayer({ ...layer, thumbnailUrl });
      setLocal(previewUrl(image));
      toast.success("Thumbnail saved");
    } catch (error) {
      toast.error(captureErrorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mb-6 flex flex-wrap items-center gap-3">
      {shown && (
        <img
          src={shown}
          alt="Thumbnail of the layer"
          className="aspect-[16/10] w-24 rounded-md border border-neutral-200 object-cover"
        />
      )}
      <Button className="px-2 py-1 text-xs" busy={busy} onClick={take}>
        {!busy && <LuImage className="size-3.5" aria-hidden />}
        Use this view as the thumbnail
      </Button>
      {layer.visibility !== "public" && (
        <p className="text-xs text-neutral-500">The catalogue shows it once the layer is public.</p>
      )}
    </div>
  );
}

const optional = (value: string) => (value.trim() === "" ? null : value.trim());

function DetailsSection({ layer, canManage }: { layer: Layer; canManage: boolean }) {
  const patch = usePatchLayer(layer);
  const [form, setForm] = useState({
    title: layer.title,
    description: layer.description ?? "",
    attribution: layer.attribution ?? "",
    licence: layer.licence ?? "",
    contact: layer.contact ?? "",
  });
  const [keywords, setKeywords] = useState<string[]>(layer.keywords ?? []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [titleError, setTitleError] = useState<string | undefined>();

  const changes: LayerUpdate = {};
  if (form.title.trim() !== layer.title) changes.title = form.title.trim();
  if (optional(form.description) !== layer.description)
    changes.description = optional(form.description);
  if (optional(form.attribution) !== layer.attribution)
    changes.attribution = optional(form.attribution);
  if (optional(form.licence) !== layer.licence) changes.licence = optional(form.licence);
  if (optional(form.contact) !== (layer.contact ?? null)) changes.contact = optional(form.contact);
  if (!sameKeywords(keywords, layer.keywords ?? [])) changes.keywords = keywords;
  const dirty = Object.keys(changes).length > 0;
  const guard = useUnsavedChangesGuard(
    dirty && !busy,
    "The layer's details have unsaved changes. They are lost if you leave.",
  );

  const set = (field: keyof typeof form) => (event: { target: { value: string } }) => {
    setForm((current) => ({ ...current, [field]: event.target.value }));
  };

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!dirty) return;
    if (changes.title !== undefined && changes.title === "") {
      setTitleError("Enter a title.");
      return;
    }
    if (changes.contact && changes.contact.length > 300) {
      setError("The contact has at most 300 characters.");
      return;
    }
    setBusy(true);
    setError(null);
    setTitleError(undefined);
    try {
      const updated = await patch(changes);
      setForm({
        title: updated.title,
        description: updated.description ?? "",
        attribution: updated.attribution ?? "",
        licence: updated.licence ?? "",
        contact: updated.contact ?? "",
      });
      setKeywords(updated.keywords ?? []);
      toast.success("Saved.");
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === "invalid_title") {
        setTitleError(caught.message);
      } else {
        toast.error(layerMessage(caught));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      title="Details"
      description="Shown in the OGC collection metadata, in map legends and in the catalogue."
    >
      <form className="space-y-4" onSubmit={save} noValidate>
        <TextField
          label="Title"
          value={form.title}
          onChange={set("title")}
          error={titleError}
          disabled={!canManage}
        />
        <MarkdownField
          label="Description"
          description="You can use Markdown, e.g. **bold**, lists and links. Lists of layers show the first line."
          value={form.description}
          onChange={(description) => setForm((current) => ({ ...current, description }))}
          disabled={!canManage}
        />
        <TextField
          label="Attribution"
          description="Credit for the data, e.g. “© City Survey Office”."
          value={form.attribution}
          onChange={set("attribution")}
          disabled={!canManage}
        />
        <TextField
          label="Licence"
          description="e.g. CC BY 4.0"
          value={form.licence}
          onChange={set("licence")}
          disabled={!canManage}
        />
        <KeywordsField
          value={keywords}
          disabled={!canManage}
          description="Help people find the layer in the catalogue. Press Enter or type a comma after each."
          onChange={(next) => {
            setKeywords(next);
          }}
        />
        <TextField
          label="Contact"
          description="Who to ask about the data, e.g. a team or an email address."
          value={form.contact}
          maxLength={300}
          onChange={set("contact")}
          disabled={!canManage}
        />
        {error && <Alert>{error}</Alert>}
        {canManage && (
          <div className="flex justify-end">
            <Button type="submit" variant="primary" busy={busy} disabled={!dirty}>
              Save
            </Button>
          </div>
        )}
      </form>
      {guard.dialog}
    </Card>
  );
}

/** The public maps that keep showing a layer made private: those the user can open, and how many more. */
interface StillShown {
  maps: MapRef[];
  others: number;
}

function StillShownText({ maps, others }: StillShown) {
  const more = `${others} ${others === 1 ? "map" : "maps"} you can't open`;
  if (maps.length === 0) {
    return `${others === 1 ? "1 public map" : `${others} public maps`} you can't open ${others === 1 ? "keeps" : "keep"} showing it.`;
  }
  return (
    <>
      These public maps keep showing it: <MapLinks maps={maps} />
      {others > 0 && ` and ${more}`}.
    </>
  );
}

/** Visibility, for whoever may change it (D-170); others read what it means now. */
function VisibilitySection({ layer }: { layer: Layer }) {
  const user = useCurrentUser();
  const storeLayer = useStoreLayer();
  const patch = usePatchLayer(layer);
  const [busy, setBusy] = useState(false);
  // A public layer is read whole by everyone, so its row rules go (D-083, D-086): ask first.
  const rowRules = useRowRulesConfirm(layer.id, "public");
  /** Asked before making it private: the public maps that keep showing it (D-170). */
  const [stillShown, setStillShown] = useState<StillShown | "unknown" | null>(null);

  async function change(visibility: Layer["visibility"]) {
    if (visibility === layer.visibility || busy) return;
    const send = async (drop: RowRuleDrop = {}) => {
      setBusy(true);
      try {
        await patch({ visibility, ...drop });
      } catch (caught) {
        if (rowRules.intercept(caught, send)) return;
        toast.error(layerMessage(caught), "The visibility could not be changed");
      } finally {
        setBusy(false);
      }
    };
    if (visibility === "public" && (await rowRules.ask(send))) return;
    if (visibility === "private") {
      setBusy(true);
      const shown = await mapsStillShowing();
      setBusy(false);
      if (shown === "unknown" || shown.maps.length + shown.others > 0) {
        setStillShown(shown);
        return;
      }
    }
    await send();
  }

  /** The public maps that keep showing the layer; "unknown" when they could not be asked for. */
  async function mapsStillShowing(): Promise<StillShown | "unknown"> {
    try {
      const { maps, otherOpening } = await api<LayerMaps>(
        `/api/layers/${encodeURIComponent(layer.id)}/maps`,
      );
      return { maps: maps.filter((map) => map.opensLayer), others: otherOpening };
    } catch {
      return "unknown";
    }
  }

  async function confirmPrivate() {
    setBusy(true);
    try {
      await patch({ visibility: "private" });
    } catch (caught) {
      toast.error(layerMessage(caught), "The visibility could not be changed");
    } finally {
      setBusy(false);
      setStillShown(null);
    }
  }

  const options: { value: Layer["visibility"]; label: string; help: string }[] = [
    {
      value: "private",
      label: "Private",
      help: "Only clients with a token (from a signed-in user or an API key) can read it.",
    },
    {
      value: "public",
      label: "Public",
      help: "Anyone can read it without signing in, through /ogc and /pub.",
    },
  ];

  if (!layer.canMakePublic) {
    const now = options.find((option) => option.value === layer.visibility);
    return (
      <Card title="Visibility">
        <p className="text-sm font-medium text-neutral-900">{now?.label}</p>
        <p className="text-xs text-neutral-500">{now?.help}</p>
        {layer.canManage && (
          <p className="mt-3 text-xs text-neutral-500">
            Changing this takes an admin, or a team that manages the layer and may make layers
            public.
          </p>
        )}
      </Card>
    );
  }

  return (
    <Card title="Visibility">
      <RadioGroup
        aria-label="Visibility"
        aria-busy={busy || undefined}
        value={layer.visibility}
        disabled={busy}
        onValueChange={(next: Layer["visibility"]) => void change(next)}
        className="space-y-2"
      >
        {options.map((option) => (
          <Radio
            key={option.value}
            value={option.value}
            label={option.label}
            description={option.help}
            disabled={busy}
            variant="card"
          />
        ))}
      </RadioGroup>
      {layer.visibility === "public" && (
        <div className="mt-3">
          <ListingField
            what="layer"
            listed={layer.listed === true}
            canAdminister={can(user, "administer")}
            onChange={async (listed) => {
              const result = await api<{ layer: Layer }>(
                `/api/layers/${encodeURIComponent(layer.id)}/listing`,
                { method: "PUT", body: { listed } },
              );
              await storeLayer(result.layer);
            }}
          />
        </div>
      )}
      <ConfirmDialog
        open={stillShown !== null}
        onOpenChange={(next) => !next && !busy && setStillShown(null)}
        title="Make this layer private?"
        confirmLabel="Make private"
        busy={busy}
        onConfirm={() => void confirmPrivate()}
      >
        <p>
          {stillShown === "unknown"
            ? "Public maps may keep showing it. They could not be looked up."
            : stillShown && <StillShownText {...stillShown} />}
        </p>
      </ConfirmDialog>
      <div className="mt-2">
        <Saving show={busy} />
      </div>
      {busy && (
        <p className="mt-2 flex items-center gap-2 text-xs text-neutral-500">
          <Spinner className="size-3.5 text-neutral-500" /> Saving…
        </p>
      )}
      {rowRules.dialog}
    </Card>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-3 gap-3 py-2">
      <dt className="text-neutral-500">{label}</dt>
      <dd className="col-span-2 break-words text-neutral-900">{children}</dd>
    </div>
  );
}

function SourceSection({ layer }: { layer: Layer }) {
  const extent = layer.extent?.map((value) => value.toFixed(5)).join(", ");
  return (
    <Card title="Source">
      <dl className="divide-y divide-neutral-100 text-sm">
        {layer.sourceType === "upload" && (
          <Row label="Source">
            {layer.hasRecipe ? "Other layers" : <UploadedFrom uploadId={layer.uploadId} />}
          </Row>
        )}
        {layer.canDownloadOriginal && (
          <Row label="Original file">
            <a
              href={`/api/layers/${encodeURIComponent(layer.id)}/upload/download`}
              className="inline-flex items-center gap-1 text-link hover:underline"
            >
              <LuDownload className="size-4" aria-hidden />
              Download original file
            </a>
          </Row>
        )}
        {layer.canManage && (
          <>
            <Row label="Table">
              <span className="font-mono">{sourceName(layer)}</span>
            </Row>
            <Row label="Geometry column">
              <span className="font-mono">{layer.geometryColumn ?? "—"}</span>
            </Row>
          </>
        )}
        <Row label="Geometry">{formatGeometry(layer.geometryType, layer.srid)}</Row>
        {layer.canManage && (
          <Row label="Primary key">
            <span className="font-mono">{layer.primaryKey ?? "—"}</span>
          </Row>
        )}
        <Row label="Extent">
          {extent ? (
            <span className="font-mono text-xs" title="west, south, east, north (WGS84)">
              {extent}
            </span>
          ) : (
            "—"
          )}
        </Row>
        {!layer.canManage && (
          <Row label="Zoom range">
            {layer.minZoom} to {layer.maxZoom}
          </Row>
        )}
      </dl>
      {!layer.canManage && <AttributeList layer={layer} />}
    </Card>
  );
}

/** For who has no Fields tab. */
function AttributeList({ layer }: { layer: Layer }) {
  return (
    <>
      <h3 className="mt-4 mb-2 text-sm font-medium text-neutral-800">
        Attributes ({layer.attributes.length})
      </h3>
      {layer.attributes.length === 0 ? (
        <p className="text-sm text-neutral-500">No attributes besides the geometry.</p>
      ) : (
        <ul
          aria-label="Attributes"
          className="divide-y divide-neutral-100 rounded-md border border-neutral-200 text-sm"
        >
          {layer.attributes.map((attribute) => (
            <li key={attribute.name} className="flex justify-between gap-3 px-3 py-1.5">
              <span className="min-w-0 break-words font-mono text-neutral-900">
                {attribute.name}
              </span>
              <span className="text-neutral-500">{attribute.type}</span>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** "Uploaded file", with the file's name and a link to the upload once known. */
function UploadedFrom({ uploadId }: { uploadId: string | null }) {
  // Uploads are for publishers and admins; a publisher sees their own teams' only (D-169).
  const hasUploads = can(useCurrentUser(), "manage_layers");
  const { data, error } = useSWR<UploadDetail, ApiError>(
    uploadId && hasUploads ? `/api/uploads/${encodeURIComponent(uploadId)}` : null,
  );
  if (!uploadId) return <>No file: it started empty, or its file was deleted</>;
  if (!hasUploads || error) return <>Uploaded file</>;
  return (
    <>
      Uploaded file{" "}
      <Link href={`/files/uploads/${uploadId}`} className="link-inline">
        {data ? data.upload.filename : "(open the upload)"}
      </Link>
    </>
  );
}

function CopyField({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable (e.g. insecure origin): the text is still selectable.
    }
  }
  return (
    <div>
      <p className="mb-1 text-sm font-medium text-neutral-800">{label}</p>
      <div className="flex gap-2">
        <Input
          readOnly
          aria-label={label}
          value={value}
          onFocus={(event) => event.target.select()}
          className="w-auto! min-w-0 flex-1 bg-neutral-50 font-mono text-xs"
        />
        <IconButton
          label={`Copy ${label}`}
          onClick={copy}
          className="border border-neutral-300 bg-surface px-3"
        >
          {copied ? (
            <LuCheck className="size-4 text-green-600" aria-hidden />
          ) : (
            <LuCopy className="size-4" aria-hidden />
          )}
        </IconButton>
      </div>
    </div>
  );
}

function LinksSection({ layer }: { layer: Layer }) {
  const origin = window.location.origin;
  const slug = encodeURIComponent(layer.slug);
  const raster = isUploadedRaster(layer);
  // Data rasters are served on /pub, imagery as OGC map tiles (D-105).
  const data = raster && isDataRaster(layer);
  return (
    <Card
      title="Links"
      description={
        layer.visibility === "private"
          ? "This layer is private: clients need a token to use these links."
          : "This layer is public: anyone can use these links."
      }
    >
      <div className="space-y-3">
        {/* Remote layers are not OGC collections (D-091). */}
        {data ? (
          <CopyField label="TileJSON" value={`${origin}/pub/layers/${slug}/tilejson.json`} />
        ) : raster ? (
          <>
            <CopyField label="OGC collection" value={`${origin}/ogc/collections/${slug}`} />
            <CopyField
              label="TileJSON"
              value={`${origin}/ogc/collections/${slug}/map/tiles/WebMercatorQuad?f=tilejson`}
            />
          </>
        ) : (
          !isRemote(layer) && (
            <>
              <CopyField label="OGC collection" value={`${origin}/ogc/collections/${slug}`} />
              <CopyField
                label="TileJSON"
                value={`${origin}/ogc/collections/${slug}/tiles/WebMercatorQuad?f=tilejson`}
              />
            </>
          )
        )}
        <CopyField label="Style" value={`${origin}/pub/layers/${slug}/style.json`} />
      </div>
    </Card>
  );
}
