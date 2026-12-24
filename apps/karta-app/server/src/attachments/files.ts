/** What a file must be to be attached (D-186), judged before it is sent; the worker looks inside. */
import { ApiError } from "../errors.js";

export const ATTACHMENT_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/pdf",
] as const;

const HEIF_TYPE = /^image\/(heic|heif|avif)(-sequence)?$/;
const HEIF_NAME = /\.(heic|heif|hif|avif)$/i;

export interface NewFile {
  filename: string;
  size: number;
  contentType: string;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: these are what is taken out.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

/** The name as it is shown and downloaded: without a folder or control characters. */
export function shownName(filename: string): string {
  return (filename.split(/[/\\]/).at(-1) ?? "").replace(CONTROL, "").trim();
}

/** A caption as it is kept: one line, without control characters; null for none. */
export function shownCaption(caption: string): string | null {
  return (
    caption
      .replace(/\r\n|[\n\r\t\u0085\u2028\u2029]/g, " ")
      .replace(CONTROL, "")
      .trim() || null
  );
}

const megabytes = (bytes: number) => `${Math.round((bytes / 1024 ** 2) * 10) / 10} MB`;

export const fileTooLarge = (maxBytes: number) =>
  new ApiError(413, "file_too_large", `The file can have at most ${megabytes(maxBytes)}.`);

/** The file as it is stored and signed; refuses one that can't be attached. */
export function checkFile(file: NewFile, maxBytes: number): NewFile {
  const filename = shownName(file.filename);
  if (!filename) throw new ApiError(400, "invalid_body", "The file needs a name.");
  const contentType = file.contentType.trim().toLowerCase();
  if (HEIF_TYPE.test(contentType) || HEIF_NAME.test(filename)) {
    throw new ApiError(
      415,
      "heic_not_supported",
      "HEIC and AVIF photos can't be added. Save the photo as JPEG, then add that.",
    );
  }
  if (!ATTACHMENT_TYPES.some((type) => type === contentType)) {
    throw new ApiError(
      415,
      "unsupported_format",
      "Only photos (JPEG, PNG or WebP) and PDFs can be added.",
    );
  }
  if (file.size === 0) throw new ApiError(400, "empty_file", "The file is empty.");
  if (file.size > maxBytes) throw fileTooLarge(maxBytes);
  return { filename, size: file.size, contentType };
}
