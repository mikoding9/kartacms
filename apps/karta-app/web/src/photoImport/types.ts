/** An import of many photos and files from a zip, as the API gives it (D-190). */
import type { CreateUploadResponse } from "../api/types.ts";
import type * as Api from "../generated/api.ts";

export type ImportStatus = PhotoImport["status"];

/**
 * What says which feature a file belongs to: its name (or a folder's), only the folder
 * it lies in, or the field, which holds the file's name.
 */
export const WAYS = ["name_has_value", "folder_has_value", "field_has_name"] as const;
export type ImportWay = (typeof WAYS)[number];

export type PhotoImport = Api.AttachmentImport;

/** The files that are left out, by reason. */
export type LeftOutCounts = Omit<PreviewCounts, "files" | "matched" | "features">;

/** Coarser than the reasons, which the report asks for by itself. */
export type ImportCounts = PhotoImport["counts"];

/** As POST /api/uploads answers, with the import. */
export type CreateImportResponse = CreateUploadResponse & { import: PhotoImport };

export type PreviewCounts = ImportPreview["counts"];

export type PreviewExample = ImportPreview["examples"][number];

export type ImportPreview = Api.AttachmentImportPreview;

/** What becomes of a file: the first in a preview, the others once the import has begun. */
export type FileOutcome = ImportFile["outcome"];

export type ImportFile = Api.AttachmentImportFile;
