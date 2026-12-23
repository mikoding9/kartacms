/**
 * "Also delete the uploaded file" in a layer's delete dialog (D-156). Off by
 * default, and not offered while another layer came from the same file, or
 * when the file turns out not to be this layer's any more.
 */
import useSWR from "swr";
import type { ApiError } from "../api/client.ts";
import type { Layer, LayerRef, Upload, UploadDetail } from "../api/types.ts";
import { Checkbox } from "../ui/index.tsx";
import { formatBytes } from "../uploads/uploadFile.ts";
import { LayerLinks } from "../uploads/uploadInUse.tsx";

export interface LayerUpload {
  /** Undefined until loaded, and when this layer no longer comes from it. */
  upload: Upload | undefined;
  /** The other layers made from the file: it can't be deleted while there are any. */
  others: LayerRef[];
  error: ApiError | undefined;
  /** Fetches the file and its layers again. */
  reload: () => void;
}

/** The file an upload layer came from, fetched while `open`. */
export function useLayerUpload(layer: Layer, open: boolean): LayerUpload {
  const { data, error, mutate } = useSWR<UploadDetail, ApiError>(
    open && layer.sourceType === "upload" && layer.uploadId
      ? `/api/uploads/${encodeURIComponent(layer.uploadId)}`
      : null,
  );
  const own = data?.layers.some((item) => item.id === layer.id) === true;
  return {
    upload: own ? data?.upload : undefined,
    others: data?.layers.filter((item) => item.id !== layer.id) ?? [],
    error,
    reload: () => void mutate(),
  };
}

export function DeleteUploadOption({
  file: { upload, others, error },
  checked,
  onCheckedChange,
  disabled,
}: {
  file: LayerUpload;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled: boolean;
}) {
  if (!upload) {
    // While it loads there is nothing to name yet; the text above says the file stays.
    // A publisher can't open another team's upload, nor delete it.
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
          ) : undefined
        }
      />
    </div>
  );
}
