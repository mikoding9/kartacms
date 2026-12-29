/**
 * Layer detail › Overview › Data source, for whoever manages it, on a layer made from an
 * upload (D-116): the file the data came from, the earlier ones, and Replace
 * data…, which uploads a new file for the same layer (ReplaceDataDialog).
 */
import { Button as BaseButton } from "@base-ui/react/button";
import { useState } from "react";
import { LuFileUp } from "react-icons/lu";
import useSWR from "swr";
import { Link } from "wouter";
import { Time } from "../activity/shared.tsx";
import type { ApiError } from "../api/client.ts";
import type { Layer, LayerFile } from "../api/types.ts";
import { Alert, Badge, Button, Spinner } from "../ui/index.tsx";
import { formatBytes } from "../uploads/uploadFile.ts";
import { ReplaceDataDialog } from "./ReplaceDataDialog.tsx";
import { Card } from "./shared.tsx";

export const layerFilesKey = (layerId: string) =>
  `/api/layers/${encodeURIComponent(layerId)}/files`;

/** Earlier files shown before "Show all". */
const EARLIER_SHOWN = 3;

const ACTION_LABEL: Record<LayerFile["action"], string> = {
  load: "First load",
  replace: "Replaced",
  reprocess: "Reprocessed",
};

/** Whether a layer's data can be replaced from the panel: from an upload, not by a recipe (D-253). */
export const isReplaceable = (layer: Layer) => layer.sourceType === "upload" && !layer.hasRecipe;

export function DataSourceSection({ layer }: { layer: Layer }) {
  const { data, error, isLoading } = useSWR<{ files: LayerFile[] }, ApiError>(
    layerFilesKey(layer.id),
  );
  const [open, setOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);

  const files = data?.files ?? [];
  const current = files.find((file) => file.current) ?? files[0] ?? null;
  const earlier = files.filter((file) => file !== current);
  const shown = showAll ? earlier : earlier.slice(0, EARLIER_SHOWN);

  return (
    <Card
      title="Data source"
      description={
        layer.kind === "raster"
          ? "The raster file this layer was made from."
          : "The file this layer's table was loaded from."
      }
      actions={
        <Button onClick={() => setOpen(true)}>
          <LuFileUp className="size-4" aria-hidden />
          Replace data…
        </Button>
      }
    >
      {isLoading ? (
        <div className="flex justify-center py-4">
          <Spinner label="Loading files" />
        </div>
      ) : error ? (
        <Alert title="The files could not be loaded">{error.message}</Alert>
      ) : !current ? (
        <p className="text-sm text-neutral-600">
          This layer started empty, without a file. Replace data loads one in place of its features.
        </p>
      ) : (
        <div className="space-y-4">
          <div>
            <h3 className="mb-1 text-sm font-medium text-neutral-800">Current file</h3>
            <FileLine file={current} withSize />
          </div>
          {earlier.length > 0 && (
            <div>
              <h3 className="mb-1 text-sm font-medium text-neutral-800">
                Earlier files ({earlier.length})
              </h3>
              <ul
                aria-label="Earlier files"
                className="divide-y divide-neutral-100 rounded-md border border-neutral-200"
              >
                {shown.map((file) => (
                  <li key={file.jobId} className="px-3 py-1.5">
                    <FileLine file={file} />
                  </li>
                ))}
              </ul>
              {earlier.length > EARLIER_SHOWN && (
                <BaseButton
                  type="button"
                  className="mt-2 text-sm text-link hover:underline"
                  aria-expanded={showAll}
                  onClick={() => setShowAll(!showAll)}
                >
                  {showAll ? "Show fewer" : `Show all ${earlier.length} earlier files`}
                </BaseButton>
              )}
            </div>
          )}
        </div>
      )}
      <ReplaceDataDialog layer={layer} open={open} onOpenChange={setOpen} />
    </Card>
  );
}

function FileLine({ file, withSize = false }: { file: LayerFile; withSize?: boolean }) {
  const name = file.filename ?? "A deleted upload";
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-sm">
      <span className="min-w-0 break-all">
        {file.uploadId && file.filename !== null ? (
          <Link href={`/files/uploads/${file.uploadId}`} className="text-link hover:underline">
            {name}
          </Link>
        ) : (
          <span className="text-neutral-700">{name}</span>
        )}
        {withSize && file.size !== null && (
          <span className="text-neutral-500"> {formatBytes(file.size)}</span>
        )}
      </span>
      <span className="flex items-center gap-2 text-xs text-neutral-500">
        <Badge>{ACTION_LABEL[file.action] ?? file.action}</Badge>
        <Time iso={file.finishedAt} />
      </span>
    </div>
  );
}
