/** Attachments as the API gives them (D-186), and what the panel, the viewer and the popups share of them. */

export interface AttachmentPerson {
  id: string;
  name: string;
}

export interface Attachment {
  id: string;
  /** Null until the worker has looked at the file. */
  kind: "image" | "pdf" | null;
  status: "pending" | "processing" | "ready" | "failed";
  /** Null for a photo that isn't one's to edit. */
  filename: string | null;
  caption: string | null;
  /** Bytes of the file as it came. */
  size: number;
  width: number | null;
  height: number | null;
  /** Signed addresses, for 5 minutes: of a photo's two sizes, and of a PDF as a download. */
  small: string | null;
  large: string | null;
  file: string | null;
  error: string | null;
  createdAt: string;
  /** The rest only for who may edit the feature. */
  createdBy?: AttachmentPerson | null;
  /** Among the deleted ones only. */
  deletedAt?: string;
  deletedBy?: AttachmentPerson | null;
}

/** A photo that can be shown. */
export const isPhoto = (a: Attachment): boolean => a.kind === "image" && a.status === "ready";

/** Signed addresses run out after 5 minutes: a list older than this is asked for again before use. */
export const LIST_MAX_AGE_MS = 4 * 60_000;

/** The address if it is a full http(s) one: nothing else is set as a link or a picture. */
export function httpUrl(address: string | null | undefined): string | undefined {
  return address && /^https?:\/\//i.test(address) && URL.canParse(address) ? address : undefined;
}
