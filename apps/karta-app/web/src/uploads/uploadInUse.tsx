/** Why an uploaded file could not be deleted (D-156), with links to the layers that use it. */
import { Fragment } from "react";
import { Link } from "wouter";
import { ApiError } from "../api/client.ts";
import type { LayerRef, Upload } from "../api/types.ts";
import type { BulkFailure } from "../ui/bulk.tsx";

/** Files named in one toast; the rest are counted. */
const FAILURES_SHOWN = 3;

/** The layers a 409 `upload_in_use` names; empty when a job is what uses the file. */
function layersInUse(error: unknown): LayerRef[] {
  if (!(error instanceof ApiError) || error.code !== "upload_in_use") return [];
  const { layers } = error.details;
  return Array.isArray(layers) ? (layers as LayerRef[]) : [];
}

/** Links to layers, separated by commas. */
export function LayerLinks({
  layers,
  className = "underline",
}: {
  layers: LayerRef[];
  className?: string;
}) {
  return layers.map((layer, index) => (
    <Fragment key={layer.id}>
      {index > 0 && ", "}
      <Link href={`/layers/${layer.id}`} className={className}>
        {layer.title}
      </Link>
    </Fragment>
  ));
}

/** The server's message, then the layers that use the file. */
export function UploadDeleteError({ error }: { error: unknown }) {
  const layers = layersInUse(error);
  return (
    <>
      {error instanceof ApiError ? error.message : "Something went wrong. Try again."}
      {layers.length > 0 && (
        <>
          {" "}
          Used by: <LayerLinks layers={layers} />
        </>
      )}
    </>
  );
}

/** A bulk delete's failures, each with its file name and reason. */
export function UploadDeleteFailures({ failures }: { failures: BulkFailure<Upload>[] }) {
  const more = failures.length - FAILURES_SHOWN;
  return (
    <ul className="space-y-1">
      {failures.slice(0, FAILURES_SHOWN).map(({ item, error }) => (
        <li key={item.id} className="break-words">
          <span className="font-medium">{item.filename}</span>: <UploadDeleteError error={error} />
        </li>
      ))}
      {more > 0 && <li>{more === 1 ? "And 1 more file." : `And ${more} more files.`}</li>}
    </ul>
  );
}
