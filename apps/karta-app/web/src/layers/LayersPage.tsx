import { LuPlus } from "react-icons/lu";
import useSWR from "swr";
import { Link, useLocation } from "wouter";
import type { ApiError } from "../api/client.ts";
import type { Layer } from "../api/types.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { APP_NAME } from "../brand/name.ts";
import { isUploadedRaster, KIND_LABEL, rasterKind } from "../raster/raster.ts";
import { Alert, Button, EmptyState, PageHeader, Spinner } from "../ui/index.tsx";
import { isRemote, protocolLabel } from "./remote.ts";
import {
  formatDate,
  formatGeometry,
  ModeBadge,
  RemoteBadges,
  RowsLimitedBadge,
  sourceName,
  VisibilityBadge,
} from "./shared.tsx";

/** The layers list (docs/architecture/07-admin-panel.md, "Layers"). */
export function LayersPage() {
  const isAdmin = useCurrentUser()?.isAdmin === true;
  const [, navigate] = useLocation();
  const { data, error, isLoading } = useSWR<{ layers: Layer[] }, ApiError>("/api/layers");

  const addButton = isAdmin ? (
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
      {isLoading ? (
        <div className="flex justify-center py-12">
          <Spinner label="Loading layers" />
        </div>
      ) : error ? (
        <Alert title="The layers could not be loaded">{error.message}</Alert>
      ) : !data || data.layers.length === 0 ? (
        <EmptyState title="No layers yet" action={addButton}>
          {isAdmin
            ? "Add a layer from a PostGIS table or an uploaded file to publish it as tiles and features."
            : "No layers are shared with your role yet. Ask an admin."}
        </EmptyState>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-neutral-200 bg-surface">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-neutral-200 bg-neutral-50 text-xs font-medium tracking-wide text-neutral-600 uppercase">
              <tr>
                <th scope="col" className="px-4 py-2.5">
                  Title
                </th>
                <th scope="col" className="px-4 py-2.5">
                  Source
                </th>
                <th scope="col" className="px-4 py-2.5">
                  Geometry
                </th>
                <th scope="col" className="px-4 py-2.5">
                  Visibility
                </th>
                <th scope="col" className="px-4 py-2.5">
                  Updated
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100">
              {data.layers.map((layer) => (
                <tr key={layer.id} className="hover:bg-neutral-50">
                  <td className="px-4 py-2.5">
                    <span className="flex flex-wrap items-center gap-2">
                      <Link
                        href={`/layers/${layer.id}`}
                        className="font-medium text-link hover:underline"
                      >
                        {layer.title}
                      </Link>
                      {/* Live is the usual mode: only the others are marked. Rasters are always published. */}
                      {layer.mode !== "live" && !isUploadedRaster(layer) && (
                        <ModeBadge mode={layer.mode} />
                      )}
                      {layer.access === "rows" && <RowsLimitedBadge />}
                      <RemoteBadges layer={layer} />
                    </span>
                  </td>
                  <td className="px-4 py-2.5 font-mono text-xs text-neutral-700">
                    {isRemote(layer)
                      ? protocolLabel(layer.remote?.protocol)
                      : isUploadedRaster(layer)
                        ? "Uploaded raster"
                        : sourceName(layer)}
                  </td>
                  <td className="px-4 py-2.5 text-neutral-700">
                    {layer.kind === "raster" ? (
                      <RasterKindText layer={layer} />
                    ) : (
                      formatGeometry(layer.geometryType, layer.srid)
                    )}
                  </td>
                  <td className="px-4 py-2.5">
                    <VisibilityBadge visibility={layer.visibility} />
                  </td>
                  <td className="px-4 py-2.5 whitespace-nowrap text-neutral-600">
                    <time dateTime={layer.updatedAt}>{formatDate(layer.updatedAt)}</time>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** "Raster", and its kind for an uploaded one: "Raster · Data". */
function RasterKindText({ layer }: { layer: Layer }) {
  const kind = rasterKind(layer);
  return <>{kind ? `Raster · ${KIND_LABEL[kind]}` : "Raster"}</>;
}
