import { LuPlus } from "react-icons/lu";
import useSWR, { useSWRConfig } from "swr";
import { Link, useLocation } from "wouter";
import { NoTeamNote } from "../access/NoTeamNote.tsx";
import { type ApiError, api } from "../api/client.ts";
import type { Layer } from "../api/types.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { APP_NAME } from "../brand/name.ts";
import { isUploadedRaster, KIND_LABEL, rasterKind } from "../raster/raster.ts";
import { BulkAction, runBulk } from "../ui/bulk.tsx";
import {
  Alert,
  Button,
  DataTable,
  EmptyState,
  PageHeader,
  type TableColumn,
  type TableFilter,
  useTableView,
} from "../ui/index.tsx";
import { isRemote, protocolLabel } from "./remote.ts";
import {
  formatDate,
  formatGeometry,
  MODE_LABEL,
  ModeBadge,
  RemoteBadges,
  RowsLimitedBadge,
  sourceName,
  VisibilityBadge,
} from "./shared.tsx";

const COLUMNS: TableColumn<Layer>[] = [
  {
    id: "title",
    header: "Title",
    accessorFn: (layer) => layer.title,
    enableSorting: true,
    enableHiding: false,
    cell: ({ row: { original: layer } }) => (
      <span className="flex flex-wrap items-center gap-2">
        <Link href={`/layers/${layer.id}`} className="font-medium text-link hover:underline">
          {layer.title}
        </Link>
        {/* Live is the usual mode: only the others are marked. Rasters are always published. */}
        {layer.mode !== "live" && !isUploadedRaster(layer) && <ModeBadge mode={layer.mode} />}
        {layer.access === "rows" && <RowsLimitedBadge />}
        <RemoteBadges layer={layer} />
      </span>
    ),
  },
  {
    id: "source",
    header: "Source",
    meta: { className: "font-mono text-xs text-neutral-700" },
    cell: ({ row: { original: layer } }) =>
      isRemote(layer)
        ? protocolLabel(layer.remote?.protocol)
        : isUploadedRaster(layer)
          ? "Uploaded raster"
          : sourceName(layer),
  },
  {
    id: "kind",
    header: "Geometry",
    accessorFn: (layer) => layer.kind,
    meta: { className: "text-neutral-700" },
    cell: ({ row: { original: layer } }) =>
      layer.kind === "raster" ? (
        <RasterKindText layer={layer} />
      ) : (
        formatGeometry(layer.geometryType, layer.srid)
      ),
  },
  {
    id: "visibility",
    header: "Visibility",
    cell: ({ row }) => <VisibilityBadge visibility={row.original.visibility} />,
  },
  {
    id: "updated",
    header: "Updated",
    accessorFn: (layer) => layer.updatedAt,
    enableSorting: true,
    sortDescFirst: true,
    meta: { className: "whitespace-nowrap text-neutral-600" },
    cell: ({ row }) => (
      <time dateTime={row.original.updatedAt}>{formatDate(row.original.updatedAt)}</time>
    ),
  },
];

const FILTERS: TableFilter<Layer>[] = [
  {
    id: "kind",
    label: "Kind",
    options: [
      { value: "vector", label: "Vector" },
      { value: "raster", label: "Raster" },
    ],
  },
  {
    id: "source",
    label: "Source",
    options: [
      { value: "postgis_table", label: "PostGIS table" },
      { value: "upload", label: "Upload" },
      { value: "remote", label: "Remote" },
    ],
  },
  {
    id: "mode",
    label: "Mode",
    options: Object.entries(MODE_LABEL).map(([value, label]) => ({ value, label })),
  },
  {
    id: "visibility",
    label: "Visibility",
    options: [
      { value: "private", label: "Private" },
      { value: "public", label: "Public" },
    ],
  },
];

const LAYER_NOUN = ["layer", "layers"] as const;
const layerCount = (count: number) => (count === 1 ? "1 layer" : `${count} layers`);

/**
 * The layers bulk bar (D-145), for admins: visibility and delete, one PATCH or
 * DELETE per layer. A layer with row rules refuses to go public (D-055); that
 * failure is counted and shown, and its rules stay.
 */
function LayersBulkActions({ selected, clear }: { selected: Layer[]; clear: () => void }) {
  const { mutate } = useSWRConfig();
  const refresh = () => mutate((key) => typeof key === "string" && key.startsWith("/api/layers"));
  const setVisibility = (visibility: Layer["visibility"]) => (layer: Layer) =>
    api(`/api/layers/${layer.id}`, { method: "PATCH", body: { visibility } });
  const toPublic = selected.filter((layer) => layer.visibility !== "public");
  const toPrivate = selected.filter((layer) => layer.visibility !== "private");
  return (
    <>
      <BulkAction
        label="Make public"
        disabled={toPublic.length === 0}
        confirm={{
          title: `Make ${layerCount(toPublic.length)} public?`,
          body: "Anyone can then read them without signing in, through /ogc and /pub. A layer with row rules is left private.",
          confirmLabel: "Make public",
        }}
        run={() =>
          runBulk(
            toPublic,
            setVisibility("public"),
            { past: "Made public", verb: "make public", noun: LAYER_NOUN },
            refresh,
          )
        }
        onDone={clear}
      />
      <BulkAction
        label="Make private"
        disabled={toPrivate.length === 0}
        run={() =>
          runBulk(
            toPrivate,
            setVisibility("private"),
            { past: "Made private", verb: "make private", noun: LAYER_NOUN },
            refresh,
          )
        }
        onDone={clear}
      />
      <BulkAction
        label="Delete"
        tone="danger"
        confirm={{
          title: `Delete ${layerCount(selected.length)}?`,
          body: (
            <>
              <p>
                Their styles, caches and builds go too, and maps that use them lose them. This
                cannot be undone.
              </p>
              {selected.some((layer) => layer.sourceType === "upload") && (
                <p className="mt-3">
                  Data loaded from uploaded files goes too, but the files themselves are kept in
                  Files › Uploads.
                </p>
              )}
            </>
          ),
          confirmLabel: "Delete layers",
        }}
        run={() =>
          runBulk(
            selected,
            (layer) => api<void>(`/api/layers/${layer.id}`, { method: "DELETE" }),
            { past: "Deleted", verb: "delete", noun: LAYER_NOUN },
            refresh,
          )
        }
        onDone={clear}
      />
    </>
  );
}

/**
 * The layers list (docs/architecture/07-admin-panel.md, "Layers"): searched, filtered,
 * sorted and paged on the server (D-143).
 */
export function LayersPage() {
  const canAdminister = can(useCurrentUser(), "administer");
  const [, navigate] = useLocation();
  const table = useTableView({ sort: "title", filters: ["kind", "source", "mode", "visibility"] });
  const { data, error } = useSWR<{ layers: Layer[]; total?: number }, ApiError>(
    `/api/layers?${table.query()}`,
    { keepPreviousData: true },
  );

  const addButton = canAdminister ? (
    <Button variant="primary" onClick={() => navigate("/layers/new")}>
      <LuPlus className="size-4" aria-hidden />
      Add layer
    </Button>
  ) : undefined;

  return (
    <div>
      <PageHeader
        title="Layers"
        description={`Spatial data registered in ${APP_NAME}, served as tiles and features.`}
        actions={addButton}
      />
      <NoTeamNote />
      {error && !data ? (
        <Alert title="The layers could not be loaded">{error.message}</Alert>
      ) : (
        <DataTable
          id="layers"
          label="Layers"
          mode="server"
          table={table}
          columns={COLUMNS}
          rows={data?.layers}
          total={data?.total}
          getRowId={(layer) => layer.id}
          rowLabel={(layer) => layer.title}
          filters={FILTERS}
          selectable={canAdminister}
          bulkActions={(selected, clear) => <LayersBulkActions selected={selected} clear={clear} />}
          searchPlaceholder="Search title, table or keyword"
          skeletonColumns={5}
          empty={
            <EmptyState title="No layers yet" action={addButton}>
              {canAdminister
                ? "Add a layer from a PostGIS table or an uploaded file to publish it as tiles and features."
                : "There are no layers you can read yet. Ask an admin."}
            </EmptyState>
          }
        />
      )}
    </div>
  );
}

/** "Raster", and its kind for an uploaded one: "Raster · Data". */
function RasterKindText({ layer }: { layer: Layer }) {
  const kind = rasterKind(layer);
  return <>{kind ? `Raster · ${KIND_LABEL[kind]}` : "Raster"}</>;
}
