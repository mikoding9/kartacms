/** Sends a zip of photos and has Karta look into it (D-190). */
import { ApiError, api } from "../api/client.ts";
import {
  abortError,
  extensionOf,
  formatBytes,
  type SendFileOptions,
  sendFile,
} from "../uploads/uploadFile.ts";
import { importKey, importsKey } from "./api.ts";
import type { CreateImportResponse, PhotoImport } from "./types.ts";

/** Why the file can't be sent; null when it can. */
export function zipProblem(file: Pick<File, "name" | "size">, maxBytes: number): string | null {
  if (extensionOf(file.name) !== ".zip") {
    return `“${file.name}” is not a zip. Put the photos in one zip first: select them on your computer, right-click, and choose Compress.`;
  }
  if (file.size === 0) return `“${file.name}” is empty.`;
  if (file.size > maxBytes) {
    return `“${file.name}” is ${formatBytes(file.size)}, and a zip can have at most ${formatBytes(maxBytes)}. Make several smaller zips and add them one after the other.`;
  }
  return null;
}

/** The answer may have been lost on the way, with the work done. */
const isUncertain = (error: unknown) =>
  error instanceof ApiError && (error.status === 0 || error.status >= 500);

/**
 * `data` is the fingerprint of the data the person saw, so that a replace meanwhile
 * is noticed. Cancelled or failed, the import is taken back: it would keep the
 * layer from having another.
 */
export async function sendZip(
  layerId: string,
  data: string,
  file: File,
  options: SendFileOptions & { signal: AbortSignal },
): Promise<PhotoImport> {
  const { signal } = options;
  const { import: created, upload } = await api<CreateImportResponse>(importsKey(layerId), {
    method: "POST",
    body: { data, filename: file.name, size: file.size, contentType: "application/zip" },
  });
  const path = importKey(layerId, created.id);
  try {
    const parts = await sendFile(file, upload, options);
    const done = await complete(path, parts ? { parts } : {});
    if (signal.aborted) throw abortError();
    return done;
  } catch (error) {
    // Best effort: what stays behind is cleaned up after a day, and can be ended by hand.
    const uploadPath = `/api/uploads/${encodeURIComponent(upload.upload.id)}`;
    await api(`${uploadPath}/abort`, { method: "POST" }).catch(() => undefined);
    await api(`${path}/stop`, { method: "POST" }).catch(() => undefined);
    throw signal.aborted ? abortError() : error;
  }
}

async function complete(path: string, body: object): Promise<PhotoImport> {
  try {
    const answer = await api<{ import: PhotoImport }>(`${path}/complete`, { method: "POST", body });
    return answer.import;
  } catch (error) {
    if (!isUncertain(error)) throw error;
    // The zip took long to send: ask before giving it up.
    const now = await api<{ import: PhotoImport }>(path).catch(() => null);
    if (!now || now.import.status === "uploading") throw error;
    return now.import;
  }
}
