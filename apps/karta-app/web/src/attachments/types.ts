import type * as Api from "../generated/api.ts";

/** Attachments as the API gives them (D-186), and what the panel, the viewer and the popups share of them. */

export type Attachment = Api.Attachment;

/** A photo that can be shown. */
export const isPhoto = (a: Attachment): boolean => a.kind === "image" && a.status === "ready";

/** Signed addresses run out after 5 minutes: a list older than this is asked for again before use. */
export const LIST_MAX_AGE_MS = 4 * 60_000;

/** The address if it is a full http(s) one: nothing else is set as a link or a picture. */
export function httpUrl(address: string | null | undefined): string | undefined {
  return address && /^https?:\/\//i.test(address) && URL.canParse(address) ? address : undefined;
}
