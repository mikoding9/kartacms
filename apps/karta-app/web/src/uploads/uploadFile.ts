/**
 * Uploads a file straight to the object store (D-060), without the UI:
 * POST /api/uploads, then one PUT to a pre-signed URL, or parts in parallel,
 * then /complete, which starts the ingest job. Any failure or cancel calls
 * /abort so the server can clean up. XMLHttpRequest is used for the PUTs
 * because fetch cannot report upload progress.
 */
import { ApiError, api } from "../api/client.ts";
import type {
  CompletedPart,
  CompleteUploadInput,
  CompleteUploadResponse,
  CreateUploadInput,
  CreateUploadResponse,
  UploadPartUrls,
  UploadSettings,
} from "../api/types.ts";
import { formatBytes } from "../fields/bytes.ts";

export { formatBytes };

export interface UploadProgress {
  /** Bytes sent so far. */
  loaded: number;
  total: number;
}

export interface SendFileOptions {
  onProgress?: (progress: UploadProgress) => void;
  /** Aborting stops the requests under way. `uploadFile` also tells the server. */
  signal?: AbortSignal;
  /** Parts uploaded at the same time. */
  concurrency?: number;
  /** Part URLs requested per /parts call (the server allows 1–100). */
  partBatchSize?: number;
  /** How many times a failed part is tried again before giving up. */
  partRetries?: number;
  /** Makes the XMLHttpRequest; tests pass a fake. */
  createXhr?: () => XMLHttpRequest;
}

export interface UploadFileOptions extends SendFileOptions {
  /** What a .zip holds; the server tells other files apart by extension (M12). */
  kind?: "vector" | "raster";
  /** The team the upload and its layers belong to; only admins may leave it out (D-169). */
  teamId?: string;
  /** Replace this layer's data instead of adding layers (re-ingest, D-116). */
  replaceLayerId?: string;
  /** With `replaceLayerId`, vector only: the table in the file to load. */
  sourceTable?: string;
  /** With `replaceLayerId`, vector only: remove what the new columns no longer fit. */
  allowDroppedColumns?: boolean;
  /**
   * With `replaceLayerId`: asked when the server refuses because the features have
   * `count` photos and files, which are lost (D-186): before the file is sent
   * (`sent` false), and again after it, as some may be added during the upload.
   * Agreeing is never sent before the server has said how many there are now.
   * True goes on, agreeing to lose them; false gives up.
   */
  onAttachmentsLost?: (count: number, sent: boolean) => Promise<boolean>;
  /** A vector file but KML: how to read its coordinates; as the file says when absent (D-281). */
  sourceSrid?: number;
}

/** A PUT to storage that failed; `status` is 0 for a network failure. */
export class StorageError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** False when trying again cannot help (e.g. the ETag header is not exposed). */
    readonly retryable = true,
  ) {
    super(message);
    this.name = "StorageError";
  }
}

const CONTENT_TYPES: Record<string, string> = {
  ".gpkg": "application/geopackage+sqlite3",
  ".geojson": "application/geo+json",
  ".json": "application/json",
  ".fgb": "application/octet-stream",
  ".zip": "application/zip",
  ".csv": "text/csv",
  ".kml": "application/vnd.google-earth.kml+xml",
  ".kmz": "application/vnd.google-earth.kmz",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".jp2": "image/jp2",
};

/** ".GeoJSON" for "Roads.GeoJSON"; "" when there is none. */
export function extensionOf(filename: string): string {
  const dot = filename.lastIndexOf(".");
  return dot > 0 ? filename.slice(dot).toLowerCase() : "";
}

export function contentTypeFor(file: Pick<File, "name" | "type">): string {
  return file.type || CONTENT_TYPES[extensionOf(file.name)] || "application/octet-stream";
}

/** Every accepted extension: the server's list, and its vector and raster sets. */
export function acceptedExtensions(settings: UploadSettings): string[] {
  return [
    ...new Set([
      ...settings.extensions,
      ...settings.vectorExtensions,
      ...settings.rasterExtensions,
    ]),
  ];
}

/** True for a .csv, whose coordinates are in columns (D-119). */
export function isCsv(filename: string): boolean {
  return extensionOf(filename) === ".csv";
}

/**
 * True for a vector file whose coordinate system can be chosen (D-281): KML is always in
 * longitude and latitude. A .zip counts as vector; what it holds is asked beside it.
 */
export function takesSystem(filename: string, settings: UploadSettings): boolean {
  const extension = extensionOf(filename);
  if (extension === ".kml" || extension === ".kmz") return false;
  return extension === ".zip" || !settings.rasterExtensions.includes(extension);
}

/** Why the file cannot be uploaded, checked before anything is sent; null when it can. */
export function checkFile(
  file: Pick<File, "name" | "size">,
  settings: UploadSettings,
  /** The extensions allowed here; every accepted one by default. */
  accepted: string[] = acceptedExtensions(settings),
): string | null {
  const extension = extensionOf(file.name);
  if (!accepted.includes(extension)) {
    const spreadsheet = accepted.includes(".csv") ? " Save a spreadsheet as CSV." : "";
    return `“${file.name}” is not a supported format. Upload one of: ${accepted.join(", ")}. A Shapefile goes in a .zip with its .shp, .dbf, .shx and .prj files.${spreadsheet}`;
  }
  if (file.size === 0) return `“${file.name}” is empty.`;
  if (file.size > settings.maxBytes) {
    return `“${file.name}” is ${formatBytes(file.size)}; the limit is ${formatBytes(settings.maxBytes)}.`;
  }
  return null;
}

export const abortError = () => new DOMException("The upload was cancelled.", "AbortError");

export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

/** Rejects once the signal is aborted. */
const whenAborted = (signal: AbortSignal) =>
  new Promise<never>((_, reject) => {
    if (signal.aborted) reject(abortError());
    signal.addEventListener("abort", () => reject(abortError()), { once: true });
  });

/** PUT `body` to `url`; resolves with the response's ETag header (null if not exposed). */
export function put(
  createXhr: () => XMLHttpRequest,
  url: string,
  body: Blob,
  headers: Record<string, string>,
  onProgress: (loaded: number) => void,
  signal: AbortSignal,
): Promise<string | null> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const xhr = createXhr();
    const onAbort = () => xhr.abort();
    const done = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort);
    xhr.open("PUT", url);
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (event) => onProgress(event.loaded);
    xhr.onload = () => {
      done();
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress(body.size);
        resolve(xhr.getResponseHeader("ETag"));
      } else {
        reject(
          new StorageError(
            xhr.status,
            `The server's file storage did not accept the file (${xhr.status}). Try again. If it goes on, tell whoever runs this server.`,
          ),
        );
      }
    };
    xhr.onerror = () => {
      done();
      reject(
        new StorageError(
          0,
          "The file could not be sent. Check your connection and try again. If other pages work, tell whoever runs this server: its file storage can't be reached from here, or doesn't accept files from this address (CORS).",
        ),
      );
    };
    xhr.ontimeout = xhr.onerror;
    xhr.onabort = () => {
      done();
      reject(abortError());
    };
    xhr.send(body);
  });
}

/**
 * Sends `file` to where the server said, in one PUT or in parts; resolves with the
 * parts for the completion. Neither completes nor aborts the upload: the caller does.
 */
export async function sendFile(
  file: File,
  created: CreateUploadResponse,
  options: SendFileOptions = {},
): Promise<CompletedPart[] | undefined> {
  const signal = options.signal ?? new AbortController().signal;
  const createXhr = options.createXhr ?? (() => new XMLHttpRequest());
  const report = options.onProgress ?? (() => {});
  // Cancelled while the upload was being created.
  if (signal.aborted) throw abortError();
  report({ loaded: 0, total: file.size });

  // Abort in-flight PUTs on the first failure too, not only on cancel.
  const inner = new AbortController();
  const forward = () => inner.abort();
  signal.addEventListener("abort", forward);
  try {
    let parts: CompletedPart[] | undefined;
    if (created.method === "single") {
      await put(
        createXhr,
        created.url,
        file,
        created.headers,
        (loaded) => report({ loaded, total: file.size }),
        inner.signal,
      );
    } else {
      const base = `/api/uploads/${encodeURIComponent(created.upload.id)}`;
      parts = await uploadParts(file, created.partSize, created.partCount, base, {
        createXhr,
        report,
        signal: inner.signal,
        concurrency: options.concurrency ?? 4,
        batchSize: Math.min(Math.max(options.partBatchSize ?? 20, 1), 100),
        retries: options.partRetries ?? 2,
      });
    }
    if (signal.aborted) throw abortError();
    return parts;
  } catch (error) {
    inner.abort();
    throw signal.aborted ? abortError() : error;
  } finally {
    signal.removeEventListener("abort", forward);
  }
}

/**
 * Uploads `file` and returns the upload and its ingest job. Rejects with an
 * AbortError DOMException when cancelled through `signal`, otherwise with an
 * ApiError or StorageError; either way /abort has been called.
 */
export async function uploadFile(
  file: File,
  options: UploadFileOptions = {},
): Promise<CompleteUploadResponse> {
  const signal = options.signal ?? new AbortController().signal;
  if (signal.aborted) throw abortError();

  const ask = options.onAttachmentsLost;
  /** How many the refusal counted; null for any other failure, or when nobody is asked. */
  const lostCount = (error: unknown): number | null => {
    if (!ask || !(error instanceof ApiError) || error.code !== "attachments_lost") return null;
    return typeof error.details.count === "number" ? error.details.count : 0;
  };
  /** Whether they agree to lose that many; rejects when cancelled meanwhile. */
  const agrees = async (count: number, sent: boolean): Promise<boolean> => {
    const agreed = await Promise.race([ask?.(count, sent) ?? false, whenAborted(signal)]);
    // Cancelled while the refusal was on its way: an answer already given doesn't count.
    if (agreed && signal.aborted) throw abortError();
    return agreed;
  };

  // The layer goes with the first request too: the server refuses a replace it
  // would refuse at the end, before the file is sent for nothing.
  const create = (dropAttachments: boolean) =>
    api<CreateUploadResponse>("/api/uploads", {
      method: "POST",
      body: {
        filename: file.name,
        size: file.size,
        contentType: contentTypeFor(file),
        ...(options.teamId ? { teamId: options.teamId } : {}),
        ...(options.replaceLayerId ? { replaceLayerId: options.replaceLayerId } : {}),
        ...(dropAttachments ? { dropAttachments: true } : {}),
      } satisfies CreateUploadInput,
    });
  let created: CreateUploadResponse;
  try {
    created = await create(false);
  } catch (error) {
    const count = lostCount(error);
    if (count === null || !(await agrees(count, false))) throw error;
    created = await create(true);
  }
  const base = `/api/uploads/${encodeURIComponent(created.upload.id)}`;

  try {
    const parts = await sendFile(file, created, options);
    const body: CompleteUploadInput = {};
    if (parts) body.parts = parts;
    if (options.kind) body.kind = options.kind;
    // Absent options are left out, never sent as false or null.
    if (options.replaceLayerId) body.replaceLayerId = options.replaceLayerId;
    if (options.sourceTable) body.sourceTable = options.sourceTable;
    if (options.allowDroppedColumns) body.allowDroppedColumns = true;
    if (options.sourceSrid !== undefined) body.sourceSrid = options.sourceSrid;
    const complete = () =>
      api<CompleteUploadResponse>(`${base}/complete`, { method: "POST", body });
    try {
      return await complete();
    } catch (error) {
      // Refused before anything was changed: the file that was sent is still good.
      const count = lostCount(error);
      if (count === null || !(await agrees(count, true))) throw error;
      body.dropAttachments = true;
      return await complete();
    }
  } catch (error) {
    // Best effort: the server also cleans up uploads left pending.
    await api(`${base}/abort`, { method: "POST" }).catch(() => undefined);
    throw signal.aborted ? abortError() : error;
  }
}

async function uploadParts(
  file: File,
  partSize: number,
  partCount: number,
  base: string,
  context: {
    createXhr: () => XMLHttpRequest;
    report: (progress: UploadProgress) => void;
    signal: AbortSignal;
    concurrency: number;
    batchSize: number;
    retries: number;
  },
): Promise<CompletedPart[]> {
  const { signal, batchSize } = context;
  const loadedByPart = new Map<number, number>();
  const report = () => {
    let loaded = 0;
    for (const value of loadedByPart.values()) loaded += value;
    context.report({ loaded: Math.min(loaded, file.size), total: file.size });
  };

  // Part URLs are signed for a limited time, so they are fetched in batches as needed.
  const batches = new Map<number, Promise<Map<number, string>>>();
  const requestUrls = async (partNumbers: number[]) => {
    const { parts } = await api<UploadPartUrls>(`${base}/parts`, {
      method: "POST",
      body: { partNumbers },
      signal,
    });
    return new Map(parts.map((part) => [part.partNumber, part.url]));
  };
  const urlFor = async (partNumber: number, fresh: boolean): Promise<string> => {
    if (fresh) {
      const url = (await requestUrls([partNumber])).get(partNumber);
      if (!url) throw new ApiError(0, "missing_part_url", `No URL for part ${partNumber}.`);
      return url;
    }
    const index = Math.floor((partNumber - 1) / batchSize);
    let batch = batches.get(index);
    if (!batch) {
      const first = index * batchSize + 1;
      const last = Math.min(first + batchSize - 1, partCount);
      const numbers = Array.from({ length: last - first + 1 }, (_, i) => first + i);
      batch = requestUrls(numbers);
      batches.set(index, batch);
      // A failed batch request is not cached, so a retry asks again.
      batch.catch(() => batches.delete(index));
    }
    const url = (await batch).get(partNumber);
    if (!url) throw new ApiError(0, "missing_part_url", `No URL for part ${partNumber}.`);
    return url;
  };

  const uploadPart = async (partNumber: number): Promise<CompletedPart> => {
    const start = (partNumber - 1) * partSize;
    const blob = file.slice(start, Math.min(start + partSize, file.size));
    for (let attempt = 0; ; attempt += 1) {
      try {
        const url = await urlFor(partNumber, attempt > 0);
        const etag = await put(
          context.createXhr,
          url,
          blob,
          {},
          (loaded) => {
            loadedByPart.set(partNumber, loaded);
            report();
          },
          signal,
        );
        if (!etag) {
          throw new StorageError(
            0,
            "This server isn't set up for large files yet. Tell whoever runs it: the CORS settings of its file storage must list ETag in ExposeHeaders.",
            false,
          );
        }
        return { partNumber, etag };
      } catch (error) {
        loadedByPart.set(partNumber, 0);
        report();
        const final = error instanceof StorageError && !error.retryable;
        if (isAbortError(error) || signal.aborted || final || attempt >= context.retries) {
          throw error;
        }
      }
    }
  };

  const results: CompletedPart[] = [];
  let next = 1;
  const worker = async () => {
    while (next <= partCount) {
      if (signal.aborted) throw abortError();
      const partNumber = next;
      next += 1;
      results.push(await uploadPart(partNumber));
    }
  };
  const workers = Array.from({ length: Math.min(context.concurrency, partCount) }, worker);
  // Rejects as soon as one part gives up; the caller then aborts the others.
  await Promise.all(workers);
  return results.sort((a, b) => a.partNumber - b.partNumber);
}
