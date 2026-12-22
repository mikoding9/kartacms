import { type FormEvent, lazy, type ReactNode, Suspense, useEffect, useRef, useState } from "react";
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
import { ApiError, api } from "../api/client.ts";
import type {
  Job,
  KartaMap,
  Layer,
  LayerBuilds,
  LayerUpdate,
  MapRef,
  RefreshedColumns,
  RowRuleDrop,
  UploadDetail,
} from "../api/types.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { ExportButton } from "../exports/ExportButton.tsx";
import { layerExportable } from "../exports/formats.ts";
import { captureErrorMessage, previewUrl, uploadThumbnail } from "../map/thumbnail.ts";
import { PermissionsTab } from "../permissions/PermissionsTab.tsx";
import { useRowRulesConfirm } from "../permissions/RowRulesDialog.tsx";
import { RasterFileSection, RasterProcessingSection } from "../raster/RasterSections.tsx";
import { isDataRaster, isUploadedRaster, KIND_LABEL, rasterKind } from "../raster/raster.ts";
import { StylesTab } from "../styles/StylesTab.tsx";
import { DataSourceSection, isReplaceable } from "./DataSourceSection.tsx";
import { DataTab } from "./DataTab.tsx";
import { EditHistory } from "./EditHistory.tsx";
import { FeatureSettingsSection } from "./FeatureSettingsSection.tsx";
import { buildsKey, PublishingTab } from "./PublishingTab.tsx";
import { ProxySection, RemoteSourceSection } from "./RemoteSections.tsx";
import { columnsSummary, useDroppedColumnsConfirm } from "./refreshColumns.tsx";
import { isRemote } from "./remote.ts";

// MapLibre is most of the bundle: load it only where a map is shown.
const LayerMap = lazy(() =>
  import("../map/LayerMap.tsx").then((module) => ({ default: module.LayerMap })),
);

import { APP_NAME } from "../brand/name.ts";
import {
  Alert,
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  PageHeader,
  Spinner,
  TextArea,
  TextField,
} from "../ui/index.tsx";
import { KeywordsField, sameKeywords } from "../ui/KeywordsField.tsx";
import {
  Card,
  cx,
  formatGeometry,
  ModeBadge,
  RemoteBadges,
  RowsLimitedBadge,
  sourceName,
  useStoreLayer,
  VisibilityBadge,
} from "./shared.tsx";

const toMessage = (error: unknown) =>
  error instanceof ApiError ? error.message : "Something went wrong. Try again.";

export type LayerTab = "overview" | "data" | "styles" | "publishing" | "permissions";

/** A layer read from a table (registered or uploaded) has rows to show and serve as features. */
const hasFeatures = (layer: Layer) => layer.kind === "vector" && layer.sourceTable !== null;

/**
 * One layer, in tabs: Overview (preview, metadata, visibility, zoom range,
 * source and links) at /layers/:id, Data (the rows, D-090) at /layers/:id/data
 * (feature layers), Styles at /layers/:id/styles[/:styleId]
 * (vector layers), Publishing (mode, maximum age, cache, builds) at
 * /layers/:id/publishing and Permissions (roles and row rules) at
 * /layers/:id/permissions. Non-admins see the overview and styles, read-only (D-085).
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
  const isAdmin = useCurrentUser()?.isAdmin === true;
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
    return (
      <Alert title="The layer could not be loaded">{error?.message ?? "No data received."}</Alert>
    );
  }
  return <LayerDetail layer={data.layer} isAdmin={isAdmin} tab={tab} styleId={styleId} />;
}

function LayerDetail({
  layer,
  isAdmin,
  tab,
  styleId,
}: {
  layer: Layer;
  isAdmin: boolean;
  tab: LayerTab;
  styleId?: string | undefined;
}) {
  // Remote layers and uploaded rasters have styles of either kind.
  const hasStyles = layer.kind === "vector" || isRemote(layer) || isUploadedRaster(layer);
  const hasPublishing = isAdmin && !isRemote(layer) && layer.kind === "vector";
  return (
    <div>
      <LayerHeader layer={layer} isAdmin={isAdmin} />
      {!isAdmin && (
        <div className="mb-4">
          <Alert tone="info">
            Only admins can change layers.
            {layer.access === "rows" && " Your role reads only some rows of this layer."}
          </Alert>
        </div>
      )}
      <LayerTabs layer={layer} tab={tab} isAdmin={isAdmin} />
      {tab === "data" && hasFeatures(layer) ? (
        <DataTab layer={layer} isAdmin={isAdmin} />
      ) : tab === "styles" && hasStyles ? (
        <StylesTab layer={layer} isAdmin={isAdmin} styleId={styleId} />
      ) : tab === "publishing" && hasPublishing ? (
        <PublishingTab layer={layer} isAdmin={isAdmin} />
      ) : tab === "permissions" && isAdmin ? (
        <PermissionsTab layer={layer} />
      ) : (
        <LayerOverview layer={layer} isAdmin={isAdmin} />
      )}
    </div>
  );
}

function LayerTabs({ layer, tab, isAdmin }: { layer: Layer; tab: LayerTab; isAdmin: boolean }) {
  const tabs: { value: LayerTab; label: string; href: string }[] = [
    { value: "overview", label: "Overview", href: `/layers/${layer.id}` },
    ...(hasFeatures(layer)
      ? [{ value: "data" as const, label: "Data", href: `/layers/${layer.id}/data` }]
      : []),
    ...(layer.kind === "vector" || isRemote(layer) || isUploadedRaster(layer)
      ? [{ value: "styles" as const, label: "Styles", href: `/layers/${layer.id}/styles` }]
      : []),
    // Remote layers have nothing to publish or cache (D-091); rasters are always published (D-105).
    ...(isAdmin && !isRemote(layer) && layer.kind === "vector"
      ? [
          {
            value: "publishing" as const,
            label: "Publishing",
            href: `/layers/${layer.id}/publishing`,
          },
        ]
      : []),
    ...(isAdmin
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
  return (
    <nav aria-label="Layer sections" className="mb-6 border-b border-neutral-200">
      <ul className="-mb-px flex gap-4">
        {tabs.map((item) => (
          <li key={item.value}>
            <Link
              href={item.href}
              aria-current={item.value === current ? "page" : undefined}
              className={cx(
                "inline-block border-b-2 px-1 pb-2 text-sm font-medium",
                "focus-visible:outline-2 focus-visible:outline-primary-600",
                item.value === current
                  ? "border-primary-600 text-link-strong"
                  : "border-transparent text-neutral-600 hover:border-neutral-300 hover:text-neutral-900",
              )}
            >
              {item.label}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

function LayerOverview({ layer, isAdmin }: { layer: Layer; isAdmin: boolean }) {
  const remote = isRemote(layer);
  const raster = isUploadedRaster(layer);
  const captureRef = useRef<(() => Promise<Blob>) | null>(null);
  return (
    <div>
      <div
        className={cx(
          "h-[28rem] overflow-hidden rounded-lg border border-neutral-200 bg-surface",
          isAdmin ? "mb-2" : "mb-6",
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
            slug={layer.slug}
            valueEncoding={isDataRaster(layer) ? (layer.build?.encoding ?? undefined) : undefined}
            captureRef={captureRef}
          />
        </Suspense>
      </div>
      {isAdmin && (
        <ThumbnailBar key={`thumbnail-${layer.id}`} layer={layer} captureRef={captureRef} />
      )}
      <div className="grid gap-6 lg:grid-cols-2">
        <div className="space-y-6">
          <DetailsSection key={`details-${layer.id}`} layer={layer} isAdmin={isAdmin} />
          <VisibilitySection layer={layer} isAdmin={isAdmin} />
          {/* A remote layer's zooms are part of its source; a raster's come from its build. */}
          {!remote && !raster && (
            <ZoomSection key={`zoom-${layer.id}`} layer={layer} isAdmin={isAdmin} />
          )}
          {isAdmin && hasFeatures(layer) && (
            <FeatureSettingsSection key={`features-${layer.id}`} layer={layer} />
          )}
        </div>
        <div className="space-y-6">
          {isAdmin && isReplaceable(layer) && (
            <DataSourceSection key={`data-source-${layer.id}`} layer={layer} />
          )}
          {remote ? (
            <>
              <RemoteSourceSection layer={layer} isAdmin={isAdmin} />
              {isAdmin && <ProxySection layer={layer} />}
            </>
          ) : raster ? (
            <>
              <RasterProcessingSection layer={layer} isAdmin={isAdmin} />
              <RasterFileSection layer={layer} />
            </>
          ) : (
            <SourceSection layer={layer} isAdmin={isAdmin} />
          )}
          <LinksSection layer={layer} />
        </div>
      </div>
      {isAdmin && isReplaceable(layer) && hasFeatures(layer) && (
        <div className="mt-6">
          <EditHistory key={`edits-${layer.id}`} layer={layer} />
        </div>
      )}
    </div>
  );
}

interface RefreshAnswer {
  layer: Layer;
  columns: RefreshedColumns | null;
}

function LayerHeader({ layer, isAdmin }: { layer: Layer; isAdmin: boolean }) {
  const [, navigate] = useLocation();
  const { mutate } = useSWRConfig();
  const storeLayer = useStoreLayer();
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState<{ tone: "success" | "error"; text: ReactNode } | null>(null);
  const published = layer.mode === "published";
  const remote = isRemote(layer);
  const raster = isUploadedRaster(layer);
  const kind = rasterKind(layer);
  // Maps take vector, remote and raster layers (D-095, D-105).
  const mappable = layer.kind === "vector" || remote || raster;
  const exportable = layerExportable(layer, isAdmin);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [creatingMap, setCreatingMap] = useState(false);
  // Publishing again removes row rules (D-086); a published layer has none, but ask if it does.
  const rowRules = useRowRulesConfirm(layer.id, "publish");
  // Refresh reads the table's columns again; a gone column a rule uses asks first (D-132).
  const droppedColumns = useDroppedColumnsConfirm();
  // The maps the layer is on, named in the delete dialog (D-068).
  const { data: mapsData, error: mapsError } = useSWR<{ maps: MapRef[] }, ApiError>(
    confirmDelete ? `/api/layers/${layer.id}/maps` : null,
  );

  async function newMap() {
    setCreatingMap(true);
    setNotice(null);
    try {
      const result = await api<{ map: KartaMap }>("/api/maps", {
        method: "POST",
        body: { title: layer.title, layerIds: [layer.id] },
      });
      void mutate("/api/maps");
      navigate(`/maps/${result.map.id}`);
    } catch (error) {
      setNotice({ tone: "error", text: toMessage(error) });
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
    setNotice(null);
    try {
      const result = await postRefresh(allowDroppedColumns);
      await storeLayer(result.layer);
      const changed = columnsSummary(result.columns);
      const revisionText =
        result.layer.mode === "cached"
          ? `Refreshed. The layer is now at revision ${result.layer.revision}; cached tiles are drawn again when they are next requested.`
          : `Refreshed. The layer is now at revision ${result.layer.revision}; clients will fetch fresh tiles.`;
      setNotice({ tone: "success", text: changed ? `${revisionText} ${changed}` : revisionText });
      // A cached layer's old tiles are purged: let the Publishing tab's cache section catch up.
      if (result.layer.mode === "cached") void mutate(`/api/layers/${layer.id}/cache`);
      if (result.columns?.removedPermissions.length) {
        void mutate(`/api/layers/${layer.id}/permissions`);
      }
    } catch (error) {
      if (droppedColumns.intercept(error, () => refresh(true))) return;
      setNotice({ tone: "error", text: toMessage(error) });
    } finally {
      setRefreshing(false);
    }
  }

  /** A published layer's Refresh: publish again with the current build's maximum zoom (D-078). */
  async function rebuild(drop: RowRuleDrop = {}, allowDroppedColumns = false) {
    setRefreshing(true);
    setNotice(null);
    try {
      // The build reads the columns the layer records: capture them first (D-132).
      const refreshed = await postRefresh(allowDroppedColumns);
      await storeLayer(refreshed.layer);
      const changed = columnsSummary(refreshed.columns);
      const builds = await api<LayerBuilds>(buildsKey(layer.id));
      const current = builds.builds.find((build) => build.id === builds.currentBuildId);
      const result = await api<{ job: Job }>(`/api/layers/${layer.id}/publish`, {
        method: "POST",
        body: current ? { maxZoom: current.maxZoom, ...drop } : { ...drop },
      });
      // The Publishing tab shows the build and polls it.
      void mutate(buildsKey(layer.id), { ...builds, activeJob: result.job }, { revalidate: false });
      setNotice({
        tone: "success",
        text: (
          <>
            Rebuild started. The layer serves the current file until the new one is ready.{" "}
            {changed && <>{changed} </>}
            <Link href={`/activity/jobs/${result.job.id}`} className="underline">
              Open the job
            </Link>
          </>
        ),
      });
    } catch (error) {
      if (rowRules.intercept(error, (d) => rebuild(d, allowDroppedColumns))) return;
      if (droppedColumns.intercept(error, () => rebuild(drop, true))) return;
      setNotice({ tone: "error", text: toMessage(error) });
    } finally {
      setRefreshing(false);
    }
  }

  async function remove() {
    setDeleting(true);
    setDeleteError(null);
    try {
      await api<void>(`/api/layers/${layer.id}`, { method: "DELETE" });
      await mutate(
        "/api/layers",
        (current: { layers: Layer[] } | undefined) =>
          current ? { layers: current.layers.filter((item) => item.id !== layer.id) } : current,
        { revalidate: false },
      );
      setConfirmDelete(false);
      navigate("/layers");
    } catch (error) {
      setDeleteError(toMessage(error));
      setDeleting(false);
    }
  }

  return (
    <>
      <div className="mb-1 text-sm">
        <Link href="/layers" className="text-link hover:underline">
          Layers
        </Link>
      </div>
      <PageHeader
        title={layer.title}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <VisibilityBadge visibility={layer.visibility} />
            {!remote && !raster && <ModeBadge mode={layer.mode} />}
            {raster && <Badge tone="blue">Raster</Badge>}
            {raster && kind && <Badge>{KIND_LABEL[kind]}</Badge>}
            {layer.access === "rows" && <RowsLimitedBadge />}
            {remote && <RemoteBadges layer={layer} />}
            {!remote && <Badge>rev {layer.revision}</Badge>}
            <span className="font-mono text-xs text-neutral-500">{layer.slug}</span>
          </span>
        }
        actions={
          isAdmin ? (
            <>
              {exportable && <ExportButton layer={layer} />}
              {mappable && (
                <Button onClick={newMap} busy={creatingMap}>
                  {!creatingMap && <LuMap className="size-4" aria-hidden />}
                  New map with this layer
                </Button>
              )}
              {remote || raster ? null : published ? (
                <Button
                  onClick={() => void rebuild()}
                  busy={refreshing}
                  title="Builds the published file again from the data."
                  aria-describedby="layer-refresh-help"
                >
                  {!refreshing && <LuHammer className="size-4" aria-hidden />}
                  Rebuild
                </Button>
              ) : (
                <Button
                  onClick={() => void refresh()}
                  busy={refreshing}
                  title={`Use after the data or its columns changed outside ${APP_NAME}: reads the columns again and bumps the revision so clients refetch.`}
                  aria-describedby="layer-refresh-help"
                >
                  {!refreshing && <LuRefreshCw className="size-4" aria-hidden />}
                  Refresh
                </Button>
              )}
              <Button
                variant="danger"
                onClick={() => {
                  setDeleteError(null);
                  setConfirmDelete(true);
                }}
              >
                <LuTrash2 className="size-4" aria-hidden />
                Delete
              </Button>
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
      {isAdmin &&
        !remote &&
        !raster &&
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
      {notice && (
        <div className="mb-4">
          <Alert tone={notice.tone}>{notice.text}</Alert>
        </div>
      )}
      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={(open) => !deleting && setConfirmDelete(open)}
        title={`Delete “${layer.title}”?`}
        confirmLabel="Delete layer"
        tone="danger"
        busy={deleting}
        onConfirm={remove}
      >
        {remote ? (
          <p>
            The layer, its styles and its settings are removed from {APP_NAME}. The remote server is
            not touched.
          </p>
        ) : raster ? (
          <p>
            The layer, its styles and its files are removed from {APP_NAME}. The uploaded file stays
            in Activity › Uploads.
          </p>
        ) : layer.sourceType === "upload" ? (
          <p>
            The layer, its styles and its settings are removed from {APP_NAME}, and the data table{" "}
            <span className="font-mono">{sourceName(layer)}</span> loaded from the uploaded file is
            dropped too. This cannot be undone.
          </p>
        ) : (
          <p>
            The layer, its styles and its settings are removed from {APP_NAME}. The table{" "}
            <span className="font-mono">{sourceName(layer)}</span> itself is not touched.
          </p>
        )}
        <LayerMapsNotice maps={mapsData?.maps} failed={mapsError !== undefined} />
        {deleteError && (
          <div className="mt-3">
            <Alert>{deleteError}</Alert>
          </div>
        )}
      </ConfirmDialog>
      {rowRules.dialog}
      {droppedColumns.dialog}
    </>
  );
}

/** The maps a layer is on, in its delete dialog: deleting removes it from them. */
function LayerMapsNotice({ maps, failed }: { maps: MapRef[] | undefined; failed: boolean }) {
  if (failed) {
    return <p className="mt-3">Deleting also removes the layer from any map that shows it.</p>;
  }
  if (maps === undefined) {
    return (
      <p className="mt-3 flex items-center gap-2">
        <Spinner className="size-4 text-neutral-400" /> Looking for maps that use it…
      </p>
    );
  }
  if (maps.length === 0) return <p className="mt-3">No map uses this layer.</p>;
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
    </div>
  );
}

/** PATCH a layer and update the caches; returns an error message or null. */
function usePatchLayer(layer: Layer) {
  const storeLayer = useStoreLayer();
  return async (update: LayerUpdate): Promise<Layer> => {
    const result = await api<{ layer: Layer }>(`/api/layers/${layer.id}`, {
      method: "PATCH",
      body: update,
    });
    await storeLayer(result.layer);
    return result.layer;
  };
}

function SaveStatus({ saved, error }: { saved: boolean; error: string | null }) {
  if (error) return <Alert>{error}</Alert>;
  if (saved)
    return (
      <p role="status" className="flex items-center gap-1 text-sm text-green-700">
        <LuCheck className="size-4" aria-hidden /> Saved
      </p>
    );
  return null;
}

/**
 * Under the preview (admins): "Use this view as the thumbnail" takes a picture of
 * the preview and uploads it (D-123). The current thumbnail shows beside it while
 * the layer is public (the route serves only public items), and the new one right
 * after it is taken.
 */
function ThumbnailBar({
  layer,
  captureRef,
}: {
  layer: Layer;
  captureRef: { current: (() => Promise<Blob>) | null };
}) {
  const storeLayer = useStoreLayer();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ tone: "success" | "error"; text: string } | null>(null);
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
    setStatus(null);
    try {
      const capture = captureRef.current;
      if (!capture) throw new Error("The map is not ready.");
      const image = await capture();
      const thumbnailUrl = await uploadThumbnail({ kind: "layer", id: layer.id }, image);
      await storeLayer({ ...layer, thumbnailUrl });
      setLocal(previewUrl(image));
      setStatus({ tone: "success", text: "Thumbnail saved" });
    } catch (error) {
      setStatus({ tone: "error", text: captureErrorMessage(error) });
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
      {status?.tone === "success" && (
        <p role="status" className="flex items-center gap-1 text-sm text-green-700">
          <LuCheck className="size-4" aria-hidden /> {status.text}
        </p>
      )}
      {status?.tone === "error" && (
        <p role="alert" className="text-sm text-red-600">
          {status.text}
        </p>
      )}
      {!status && layer.visibility !== "public" && (
        <p className="text-xs text-neutral-500">The catalogue shows it once the layer is public.</p>
      )}
    </div>
  );
}

const optional = (value: string) => (value.trim() === "" ? null : value.trim());

function DetailsSection({ layer, isAdmin }: { layer: Layer; isAdmin: boolean }) {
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
  const [saved, setSaved] = useState(false);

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

  const set = (field: keyof typeof form) => (event: { target: { value: string } }) => {
    setSaved(false);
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
      setSaved(true);
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === "invalid_title") {
        setTitleError(caught.message);
      } else {
        setError(toMessage(caught));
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
          disabled={!isAdmin}
        />
        <TextArea
          label="Description"
          value={form.description}
          onChange={set("description")}
          disabled={!isAdmin}
        />
        <TextField
          label="Attribution"
          description="Credit for the data, e.g. “© City Survey Office”."
          value={form.attribution}
          onChange={set("attribution")}
          disabled={!isAdmin}
        />
        <TextField
          label="Licence"
          description="e.g. CC BY 4.0"
          value={form.licence}
          onChange={set("licence")}
          disabled={!isAdmin}
        />
        <KeywordsField
          value={keywords}
          disabled={!isAdmin}
          description="Help people find the layer in the catalogue. Press Enter or type a comma after each."
          onChange={(next) => {
            setSaved(false);
            setKeywords(next);
          }}
        />
        <TextField
          label="Contact"
          description="Who to ask about the data, e.g. a team or an email address."
          value={form.contact}
          maxLength={300}
          onChange={set("contact")}
          disabled={!isAdmin}
        />
        <SaveStatus saved={saved} error={error} />
        {isAdmin && (
          <div className="flex justify-end">
            <Button type="submit" variant="primary" busy={busy} disabled={!dirty}>
              Save
            </Button>
          </div>
        )}
      </form>
    </Card>
  );
}

function VisibilitySection({ layer, isAdmin }: { layer: Layer; isAdmin: boolean }) {
  const patch = usePatchLayer(layer);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A public layer is read whole by everyone, so its row rules go (D-083, D-086): ask first.
  const rowRules = useRowRulesConfirm(layer.id, "public");

  async function change(visibility: Layer["visibility"]) {
    if (visibility === layer.visibility || busy) return;
    setError(null);
    const send = async (drop: RowRuleDrop = {}) => {
      setBusy(true);
      setError(null);
      try {
        await patch({ visibility, ...drop });
      } catch (caught) {
        if (rowRules.intercept(caught, send)) return;
        setError(toMessage(caught));
      } finally {
        setBusy(false);
      }
    };
    if (visibility === "public" && (await rowRules.ask(send))) return;
    await send();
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

  return (
    <Card title="Visibility">
      <fieldset disabled={!isAdmin || busy} aria-busy={busy || undefined}>
        <legend className="sr-only">Visibility</legend>
        <div className="space-y-2">
          {options.map((option) => (
            <label
              key={option.value}
              className={cx(
                "flex cursor-pointer items-start gap-3 rounded-md border p-3",
                layer.visibility === option.value
                  ? "border-primary-600 bg-primary-50/50"
                  : "border-neutral-200",
                (!isAdmin || busy) && "cursor-not-allowed",
              )}
            >
              <input
                type="radio"
                name={`visibility-${layer.id}`}
                value={option.value}
                checked={layer.visibility === option.value}
                onChange={() => void change(option.value)}
                className="mt-0.5 accent-primary-600"
              />
              <span>
                <span className="block text-sm font-medium text-neutral-900">{option.label}</span>
                <span className="block text-xs text-neutral-600">{option.help}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      {busy && (
        <p className="mt-2 flex items-center gap-2 text-xs text-neutral-500">
          <Spinner className="size-3.5 text-neutral-500" /> Saving…
        </p>
      )}
      {error && (
        <div className="mt-3">
          <Alert>{error}</Alert>
        </div>
      )}
      {rowRules.dialog}
    </Card>
  );
}

function ZoomSection({ layer, isAdmin }: { layer: Layer; isAdmin: boolean }) {
  const patch = usePatchLayer(layer);
  const [min, setMin] = useState(String(layer.minZoom));
  const [max, setMax] = useState(String(layer.maxZoom));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const minZoom = Number(min);
  const maxZoom = Number(max);
  const dirty = minZoom !== layer.minZoom || maxZoom !== layer.maxZoom;

  function validate(): string | null {
    if (min.trim() === "" || max.trim() === "") return "Enter both zoom levels.";
    if (!Number.isInteger(minZoom) || !Number.isInteger(maxZoom))
      return "Zoom levels are whole numbers.";
    if (minZoom < 0 || maxZoom > 24 || minZoom > maxZoom)
      return "The zoom range must satisfy 0 ≤ minimum ≤ maximum ≤ 24.";
    return null;
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    setSaved(false);
    const problem = validate();
    if (problem) {
      setError(problem);
      return;
    }
    const update: LayerUpdate = {};
    if (minZoom !== layer.minZoom) update.minZoom = minZoom;
    if (maxZoom !== layer.maxZoom) update.maxZoom = maxZoom;
    setBusy(true);
    setError(null);
    try {
      await patch(update);
      setSaved(true);
    } catch (caught) {
      setError(toMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      title="Zoom range"
      description="Tiles are served between these zoom levels. Changing the range bumps the layer's revision, so clients fetch fresh tiles."
    >
      <form className="space-y-4" onSubmit={save} noValidate>
        <div className="grid grid-cols-2 gap-4">
          <TextField
            label="Minimum zoom"
            type="number"
            min={0}
            max={24}
            step={1}
            value={min}
            onChange={(event) => {
              setSaved(false);
              setMin(event.target.value);
            }}
            disabled={!isAdmin}
          />
          <TextField
            label="Maximum zoom"
            type="number"
            min={0}
            max={24}
            step={1}
            value={max}
            onChange={(event) => {
              setSaved(false);
              setMax(event.target.value);
            }}
            disabled={!isAdmin}
          />
        </div>
        <SaveStatus saved={saved} error={error} />
        {isAdmin && (
          <div className="flex justify-end">
            <Button type="submit" variant="primary" busy={busy} disabled={!dirty}>
              Save zoom range
            </Button>
          </div>
        )}
      </form>
    </Card>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-3 gap-3 py-2">
      <dt className="text-neutral-500">{label}</dt>
      <dd className="col-span-2 text-neutral-900">{children}</dd>
    </div>
  );
}

function SourceSection({ layer, isAdmin }: { layer: Layer; isAdmin: boolean }) {
  const extent = layer.extent?.map((value) => value.toFixed(5)).join(", ");
  return (
    <Card title="Source">
      <dl className="divide-y divide-neutral-100 text-sm">
        {layer.sourceType === "upload" && (
          <Row label="Source">
            <UploadedFrom uploadId={layer.uploadId} />
          </Row>
        )}
        {/* D-101: the stored original, for admins only (it may hold unregistered attributes). */}
        {isAdmin && layer.sourceType === "upload" && layer.uploadId && (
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
        <Row label="Table">
          <span className="font-mono">{sourceName(layer)}</span>
        </Row>
        <Row label="Geometry column">
          <span className="font-mono">{layer.geometryColumn ?? "—"}</span>
        </Row>
        <Row label="Geometry">{formatGeometry(layer.geometryType, layer.srid)}</Row>
        <Row label="Primary key">
          <span className="font-mono">{layer.primaryKey ?? "—"}</span>
        </Row>
        <Row label="Extent">
          {extent ? (
            <span className="font-mono text-xs" title="west, south, east, north (WGS84)">
              {extent}
            </span>
          ) : (
            "—"
          )}
        </Row>
      </dl>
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
              <span className="font-mono text-neutral-900">{attribute.name}</span>
              <span className="text-neutral-500">{attribute.type}</span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

/** "Uploaded file", with the file's name and a link to the upload once known. */
function UploadedFrom({ uploadId }: { uploadId: string | null }) {
  const { data } = useSWR<UploadDetail, ApiError>(
    uploadId ? `/api/uploads/${encodeURIComponent(uploadId)}` : null,
  );
  if (!uploadId) return <>Uploaded file</>;
  return (
    <>
      Uploaded file{" "}
      <Link href={`/activity/uploads/${uploadId}`} className="text-link hover:underline">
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
        <input
          readOnly
          aria-label={label}
          value={value}
          onFocus={(event) => event.target.select()}
          className="min-w-0 flex-1 rounded-md border border-neutral-300 bg-neutral-50 px-3 py-1.5 font-mono text-xs text-neutral-800"
        />
        <Button onClick={copy} aria-label={`Copy ${label}`}>
          {copied ? (
            <LuCheck className="size-4 text-green-600" aria-hidden />
          ) : (
            <LuCopy className="size-4" aria-hidden />
          )}
        </Button>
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
