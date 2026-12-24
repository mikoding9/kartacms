/** An import of many photos and files from a zip, as the API gives it (D-190). */
import type { CreateUploadResponse } from "../api/types.ts";

export type ImportStatus =
  "uploading" | "reading" | "preview" | "importing" | "done" | "stopped" | "failed" | "undone";

/** Which side was named after the other: the file's name holds the value, or the field the name. */
export type ImportWay = "name_has_value" | "field_has_name";

export interface PhotoImport {
  id: string;
  status: ImportStatus;
  filename: string;
  /** Of the zip; null once it is deleted. */
  size: number | null;
  field: string | null;
  way: ImportWay | null;
  counts: ImportCounts;
  /** 0 to 1 while it is read or imported. */
  progress: number | null;
  error: string | null;
  canUndo: boolean;
  undoUntil: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface ImportCounts {
  files: number;
  added: number;
  skipped: number;
  refused: number;
  unmatched: number;
  unusable: number;
  waiting: number;
}

export interface CreateImportResponse {
  import: PhotoImport;
  /** As POST /api/uploads answers. */
  upload: CreateUploadResponse;
}

export interface PreviewCounts {
  files: number;
  /** The files that would be added now, and to how many features. */
  matched: number;
  features: number;
  unmatched: number;
  several: number;
  overLimit: number;
  existing: number;
  repeated: number;
  unusable: number;
}

export interface PreviewExample {
  path: string;
  value: string;
  featureId: string | number;
  /** What the layer's popups show as the feature's title. */
  title: string | null;
}

export interface ImportPreview {
  /** Null when the layer has no field that could match. */
  field: string | null;
  way: ImportWay;
  /** Karta chose the field. */
  suggested: boolean;
  other: { way: ImportWay; matched: number } | null;
  counts: PreviewCounts;
  /** Sent back with the start, so that only what was seen is added. */
  fingerprint: string;
  examples: PreviewExample[];
}

/** What becomes of a file: the first in a preview, the others once the import has begun. */
export type FileOutcome =
  | "matched"
  | "several"
  | "over_limit"
  | "existing"
  | "repeated"
  | "unmatched"
  | "unusable"
  | "added"
  | "skipped"
  | "refused"
  | "waiting";

export interface ImportFile {
  path: string;
  size: number;
  outcome: FileOutcome;
  /** A sentence that says what is wrong. */
  problem: string | null;
  value: string | null;
  featureId: string | number | null;
}
