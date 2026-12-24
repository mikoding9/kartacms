/** What a file must be to be attached (D-186), told before it is sent. The server judges again. */
import { formatBytes } from "../fields/bytes.ts";

/** GET /api/attachments/settings */
export interface AttachmentSettings {
  maxBytes: number;
  perFeature: number;
  /** How many files a zip of photos can have (D-190). */
  importMaxFiles: number;
}

export const SETTINGS_KEY = "/api/attachments/settings";

const TYPE_OF_EXTENSION: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  pdf: "application/pdf",
};
const TYPES = [...new Set(Object.values(TYPE_OF_EXTENSION))];

/** For the file input. Without HEIC, so that an iPhone hands over a JPEG by itself. */
export const ACCEPT = [...TYPES, ...Object.keys(TYPE_OF_EXTENSION).map((ext) => `.${ext}`)].join();

/** The type to send: the browser's, or by the name when it doesn't know one. */
export function attachmentType(file: Pick<File, "name" | "type">): string {
  const type = file.type.toLowerCase();
  if (TYPES.includes(type)) return type;
  const extension = file.name.split(".").at(-1)?.toLowerCase() ?? "";
  return (type === "" || type === "image/jpg" ? TYPE_OF_EXTENSION[extension] : undefined) ?? type;
}

/** Why the file can't be attached, in the server's words; null when it can. */
export function attachmentProblem(
  file: Pick<File, "name" | "type" | "size">,
  settings: Pick<AttachmentSettings, "maxBytes"> | undefined,
): string | null {
  if (/^image\/(heic|heif|avif)/i.test(file.type) || /\.(heic|heif|hif|avif)$/i.test(file.name)) {
    return "HEIC and AVIF photos can't be added. Save the photo as JPEG, then add that.";
  }
  if (!TYPES.includes(attachmentType(file))) {
    return "Only photos (JPEG, PNG or WebP) and PDFs can be added.";
  }
  if (file.size === 0) return "The file is empty.";
  if (settings && file.size > settings.maxBytes) {
    return `The file is ${formatBytes(file.size)}; it can have at most ${formatBytes(settings.maxBytes)}.`;
  }
  return null;
}

export const tooManyText = (perFeature: number) =>
  `A feature can have at most ${perFeature} photos and files. Delete one first.`;

export const filesText = (count: number) =>
  count === 1 ? "1 photo or file" : `${count.toLocaleString()} photos and files`;
