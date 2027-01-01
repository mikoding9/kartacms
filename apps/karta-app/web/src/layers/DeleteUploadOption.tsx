/**
 * "Also delete the uploaded file" in a layer's delete dialog (D-156). On by
 * default (D-258): keeping the file is the exception. Not offered while another
 * layer came from the same file, or when the file turns out not to be this
 * layer's any more.
 */
import useSWR from "swr";
import type { ApiError } from "../api/client.ts";
import type { Layer, LayerRef, MyStorage, ShownUpload, UploadDetail } from "../api/types.ts";
import { Checkbox } from "../ui/index.tsx";
import { keptFileText } from "../uploads/storage.tsx";
import { formatBytes } from "../uploads/uploadFile.ts";
import { LayerLinks } from "../uploads/uploadInUse.tsx";

export interface LayerUpload {
  /** Undefined until loaded, and when this layer no longer comes from it. */
  upload: ShownUpload | undefined;
  /** The other layers made from the file: it can't be deleted while there are any. */
  others: LayerRef[];
  error: ApiError | undefined;
  /** The file is being looked up: what goes is not known yet. */
  loading: boolean;
  /** Fetches the file and its layers again. */
  reload: () => void;
}

/** The file an upload layer came from, fetched while `open`. */
export function useLayerUpload(layer: Layer, open: boolean): LayerUpload {
  const key =
    open && layer.sourceType === "upload" && layer.uploadId
      ? `/api/uploads/${encodeURIComponent(layer.uploadId)}`
      : null;
  const { data, error, mutate } = useSWR<UploadDetail, ApiError>(key);
  const own = data?.layers.some((item) => item.id === layer.id) === true;
  return {
    upload: own ? data?.upload : undefined,
    others: data?.layers.filter((item) => item.id !== layer.id) ?? [],
    error,
    loading: key !== null && data === undefined && error === undefined,
    reload: () => void mutate(),
  };
}

export function DeleteUploadOption({
  file: { upload, others, error, loading },
  checked,
  onCheckedChange,
  disabled,
  storage,
}: {
  file: LayerUpload;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled: boolean;
  /** For how long a kept file stays, where files that no layer uses are deleted (D-258). */
  storage: MyStorage | undefined;
}) {
  const kept = (whose: string) => `Untick to keep the file. ${keptFileText(storage, whose)}`;
  if (loading) {
    // The box itself, unseen, holds the room it will take: the dialog doesn't grow under
    // the pointer when the answer comes. What is seen says why Delete is off.
    return (
      <div className="relative mt-3">
        <div className="invisible" aria-hidden>
          <Checkbox
            checked
            disabled
            onCheckedChange={() => undefined}
            label="Also delete the uploaded file (file.gpkg, 10 MB)"
            description={kept("your storage")}
          />
        </div>
        <p className="absolute inset-0" role="status">
          Looking up the uploaded file…
        </p>
      </div>
    );
  }
  if (!upload) {
    // While it loads there is nothing to name yet. A publisher can't open another
    // team's upload, nor delete it: the text above says the file stays.
    return error && error.status !== 404 && error.status !== 403 ? (
      <p className="mt-3">
        The uploaded file could not be looked up, so it can only be deleted in Files › Uploads.
      </p>
    ) : null;
  }
  const shared = others.length > 0;
  return (
    <div className="mt-3">
      <Checkbox
        checked={checked && !shared}
        onCheckedChange={onCheckedChange}
        disabled={disabled || shared}
        label={
          <span className="break-words">
            Also delete the uploaded file ({upload.filename}, {formatBytes(upload.size)})
          </span>
        }
        description={
          shared ? (
            <>
              {others.length === 1 ? "Another layer uses" : "Other layers use"} this file:{" "}
              <LayerLinks layers={others} />
            </>
          ) : (
            kept(upload.mine ? "your storage" : "the storage of the person who uploaded it")
          )
        }
      />
    </div>
  );
}
