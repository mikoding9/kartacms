/** Storage settings, all from the environment (rule 5). Mirrors Config["storage"]. */
export interface StorageSettings {
  /** Where the app sends its own requests, e.g. http://rustfs:9000. */
  endpoint: string;
  bucket: string;
  /** Empty, or ends with "/". Every key is relative to it; callers never see it. */
  prefix: string;
  region: string;
  accessKey: string;
  secretKey: string;
}

export interface StorageOptions {
  /** Replaces the global fetch for requests the app makes (tests). */
  fetch?: typeof fetch;
  /** Aborts a request to storage after this many milliseconds. */
  requestTimeoutMs?: number;
}

/** Bytes the app can send in one request. Streams go through multipartUpload. */
export type PutBody = Uint8Array | string | Blob;

/** Inclusive byte range, as in an HTTP Range header. */
export interface ByteRange {
  start: number;
  end: number;
}

export interface GetResult {
  /** 200 for a whole object, 206 for a range. */
  status: 200 | 206;
  /** Without the surrounding quotes. */
  etag: string | undefined;
  contentLength: number | undefined;
  /** E.g. "bytes 10-19/1000"; only for a range. */
  contentRange: string | undefined;
  contentType: string | undefined;
  body: ReadableStream<Uint8Array>;
  /** Reads the whole body. Use body for large objects. */
  bytes(): Promise<Uint8Array>;
}

export interface HeadResult {
  size: number;
  /** Without the surrounding quotes. */
  etag: string;
}

export interface PresignOptions {
  /** Lifetime of the URL in seconds (1 to 604800). */
  expiresIn: number;
}

export interface PresignGetOptions extends PresignOptions {
  /**
   * Signed into the URL as `response-content-disposition`: the browser saves
   * the file under this name (D-100, D-101).
   */
  filename?: string | undefined;
}

export interface PresignPutOptions extends PresignOptions {
  /** Signed into the URL: the client must send exactly this Content-Type. */
  contentType?: string;
  /** Signed into the URL as Content-Length: storage refuses a body of another size (D-196). */
  size: number;
}

export interface PresignPartOptions extends PresignOptions {
  /** As for a single PUT: the exact size of this part. */
  size: number;
}

export interface MultipartOptions {
  /** Bytes per part; at least 5 MiB (S3's minimum for every part but the last). */
  partSize: number;
  contentType?: string;
}

/**
 * The only door to object storage in karta-app (D-056). Keys are relative to
 * the configured prefix; the module adds it. Uses only the small S3 feature
 * set (rule 6): no bucket-level settings of any kind.
 */
export interface Storage {
  put(key: string, body: PutBody, options?: { contentType?: string }): Promise<{ etag: string }>;
  /** Resolves to null when the object does not exist. */
  get(key: string, options?: { range?: ByteRange }): Promise<GetResult | null>;
  /** Resolves to null when the object does not exist. */
  head(key: string): Promise<HeadResult | null>;
  /** Deleting a missing object is not an error. */
  delete(key: string): Promise<void>;
  /**
   * Uploads in parts of partSize bytes (the last may be smaller), then
   * completes the upload; aborts it if anything fails.
   */
  multipartUpload(
    key: string,
    source: Uint8Array | Blob | AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
    options: MultipartOptions,
  ): Promise<{ etag: string; size: number; parts: number }>;
  /** A GET URL on the public storage URL. Local signing, no request. */
  presignGet(key: string, options: PresignGetOptions): Promise<string>;
  /** A PUT URL on the public storage URL. Local signing, no request. */
  presignPut(key: string, options: PresignPutOptions): Promise<string>;

  /*
   * Multipart upload driven by another client, such as a browser uploading
   * straight to storage (D-060): the app starts it, signs a PUT URL for each
   * part, and completes or aborts it. The client reads each part's ETag from
   * the PUT response (bucket CORS exposes it).
   */
  /** Starts a multipart upload and returns its upload id. */
  createMultipartUpload(key: string, options?: { contentType?: string }): Promise<string>;
  /** A PUT URL for one part (1 to 10000) on the public storage URL. Local signing, no request. */
  presignUploadPart(
    key: string,
    uploadId: string,
    partNumber: number,
    options: PresignPartOptions,
  ): Promise<string>;
  /** Sends one part itself, for a file the app fetches (D-176). */
  uploadPart(
    key: string,
    uploadId: string,
    partNumber: number,
    body: Uint8Array,
  ): Promise<UploadedPart>;
  /** Completes the upload from the parts' numbers and ETags, in any order. */
  completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: UploadedPart[],
  ): Promise<{ etag: string }>;
  /** Aborts the upload and removes its parts. Aborting an unknown upload is not an error. */
  abortMultipartUpload(key: string, uploadId: string): Promise<void>;
}

export interface UploadedPart {
  partNumber: number;
  /** With or without the surrounding quotes. */
  etag: string;
}

export interface CheckedStorage extends Storage {
  /**
   * What the app's key may not do though the app needs it (D-221), such as
   * "write uploads/". Empty when it may do everything that can be told; reading only
   * where there is a file. Stores nothing. Throws when storage doesn't answer.
   */
  refusals(): Promise<string[]>;
}
