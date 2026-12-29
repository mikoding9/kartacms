import { LuPlus } from "react-icons/lu";
import useSWR, { useSWRConfig } from "swr";
import { Link, useLocation } from "wouter";
import { NoTeamNote } from "../access/NoTeamNote.tsx";
import { type ApiError, api } from "../api/client.ts";
import type { Layer } from "../api/types.ts";
import { can, canAddData, NEEDS_TEAM } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { APP_NAME } from "../brand/name.ts";
import { isUploadedRaster, KIND_LABEL, rasterKind } from "../raster/raster.ts";
import { WithSample } from "../sample/SampleOffer.tsx";
import { BulkAction, type BulkFailure, runBulk } from "../ui/bulk.tsx";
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
import { layerMessage } from "./messages.ts";
import { isRemote, protocolLabel } from "./remote.ts";
import {
  formatDate,
  formatGeometry,
  isDeletable,
  LayerIcon,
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
        <span className="flex min-w-0 items-center gap-2">
          <LayerIcon layer={layer} />
          <Link href={`/layers/${layer.id}`} className="font-medium text-link hover:underline">
            {layer.title}
          </Link>
        </span>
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
          : layer.sourceTable
            ? sourceName(layer)
            : layer.sourceType === "upload"
              ? "Uploaded file"
              : "Database table",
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

/** The first failure in the panel's words, e.g. someone else's map uses the layer. */
const explainRefusal = (failures: BulkFailure<Layer>[]) => layerMessage(failures[0]?.error);

const LAYER_NOUN = ["layer", "layers"] as const;
const layerCount = (count: number) => (count === 1 ? "1 layer" : `${count} layers`);

/**
 * The layers bulk bar (D-145): visibility and delete, one PATCH or DELETE per
 * layer, each for the ticked layers the user may do it to (D-169, D-170); an
 * action they can do to none of them isn't shown. A layer with row rules refuses to go public (D-055); that
 * failure is counted and shown, and its rules stay.
 */
function LayersBulkActions({ selected, clear }: { selected: Layer[]; clear: () => void }) {
  const canAdminister = can(useCurrentUser(), "administer");
  const { mutate } = useSWRConfig();
  const refresh = () => mutate((key) => typeof key === "string" && key.startsWith("/api/layers"));
  const setVisibility = (visibility: Layer["visibility"]) => (layer: Layer) =>
    api(`/api/layers/${layer.id}`, { method: "PATCH", body: { visibility } });
  const switchable = selected.filter((layer) => layer.canMakePublic);
  const deletable = selected.filter((layer) => isDeletable(layer, canAdminister));
  const toPublic = switchable.filter((layer) => layer.visibility !== "public");
  const toPrivate = switchable.filter((layer) => layer.visibility !== "private");
  const left = selected.length - deletable.length;
  if (switchable.length === 0 && deletable.length === 0) {
    return <span className="text-sm text-neutral-600">You can't change these layers.</span>;
  }
  return (
    <>
      {switchable.length > 0 && (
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
                explainRefusal,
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
                explainRefusal,
              )
            }
            onDone={clear}
          />
        </>
      )}
      {deletable.length > 0 && (
        <BulkAction
          label="Delete"
          tone="danger"
          confirm={{
            title: `Delete ${layerCount(deletable.length)}?`,
            body: (
              <>
                <p>
                  Their styles, caches and builds go too, and maps that use them lose them. Layers
                  made from them keep their data, and are no longer made again. This cannot be
                  undone.
                </p>
                {left > 0 && (
                  <p className="mt-3">
                    The other {left} selected {left === 1 ? "is" : "are"} left as{" "}
                    {left === 1 ? "it is" : "they are"}: you can't delete{" "}
                    {left === 1 ? "it" : "them"}.
                  </p>
                )}
                {deletable.some((layer) => layer.sourceType === "upload") && (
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
              deletable,
              (layer) => api<void>(`/api/layers/${layer.id}`, { method: "DELETE" }),
              { past: "Deleted", verb: "delete", noun: LAYER_NOUN },
              refresh,
              explainRefusal,
            )
          }
          onDone={clear}
        />
      )}
    </>
  );
}

/**
 * The layers list (docs/architecture/07-admin-panel.md, "Layers"): searched, filtered,
 * sorted and paged on the server (D-143).
 */
export function LayersPage() {
  const user = useCurrentUser();
  const canAdminister = can(user, "administer");
  const canAdd = canAddData(user);
  const [, navigate] = useLocation();
  const table = useTableView({ sort: "title", filters: ["kind", "source", "mode", "visibility"] });
  const { data, error } = useSWR<{ layers: Layer[]; total?: number }, ApiError>(
    `/api/layers?${table.query()}`,
    { keepPreviousData: true },
  );

  const addButton = canAdd ? (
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
          // Publishers get the tick boxes once a layer on the page is theirs to change.
          selectable={canAdminister || (data?.layers ?? []).some((layer) => layer.canManage)}
          bulkActions={(selected, clear) => <LayersBulkActions selected={selected} clear={clear} />}
          searchPlaceholder="Search title, table or keyword"
          skeletonColumns={5}
          empty={
            <EmptyState title="No layers yet" action={<WithSample>{addButton}</WithSample>}>
              {canAdminister
                ? "Add a layer from a PostGIS table or an uploaded file to publish it as tiles and features."
                : canAdd
                  ? "Upload a file to make your first layer."
                  : can(user, "manage_layers")
                    ? NEEDS_TEAM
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
