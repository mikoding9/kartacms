/** An import of many photos and files from a zip, as the API gives it (D-190). */
import type { CreateUploadResponse } from "../api/types.ts";

export type ImportStatus =
  "uploading" | "reading" | "preview" | "importing" | "done" | "stopped" | "failed" | "undone";

/**
 * What says which feature a file belongs to: its name (or a folder's), only the folder
 * it lies in, or the field, which holds the file's name.
 */
export const WAYS = ["name_has_value", "folder_has_value", "field_has_name"] as const;
export type ImportWay = (typeof WAYS)[number];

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

/** The files that are left out, by reason. */
export interface LeftOutCounts {
  unmatched: number;
  several: number;
  overLimit: number;
  existing: number;
  repeated: number;
  unusable: number;
}

/** Coarser than the reasons, which the report asks for by itself. */
export interface ImportCounts {
  files: number;
  /** Those that matched when it was started. */
  toAdd: number;
  added: number;
  /** There already, or twice in the zip. */
  skipped: number;
  refused: number;
  /** No feature, more than one, or one with too many. */
  unmatched: number;
  unusable: number;
  /** Of `toAdd`, those it hasn't come to. */
  waiting: number;
}

/** As POST /api/uploads answers, with the import. */
export type CreateImportResponse = CreateUploadResponse & { import: PhotoImport };

export interface PreviewCounts extends LeftOutCounts {
  files: number;
  /** The files that would be added now, and to how many features. */
  matched: number;
  features: number;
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
  /** The ways that would match something else. */
  others: { way: ImportWay; matched: number }[];
  counts: PreviewCounts;
  /**
   * Files that match by a bare number, in a folder that no feature is called like: it may
   * only count the photos. Null when there are none.
   */
  numbered: { files: number; example: { path: string; value: string } } | null;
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
