/** How the bell and its toasts tell of an import's two jobs (D-190). */

/** An import of many photos: it is followed on a page of its own. */
export const isPhotoImport = (type: string) =>
  type === "attachment_import_read" || type === "attachment_import";

/** Why the zip, or the rest of it, was refused: the job itself went well then. */
export function refusal(result: Record<string, unknown> | null): string | null {
  return typeof result?.refused === "string" ? result.refused : null;
}

/** `layer`: its title, once it is known. */
export function importTitle(type: string, failed: boolean, layer: string | undefined): string {
  const photos = layer === undefined ? "photos" : `photos for ${layer}`;
  if (type === "attachment_import_read") {
    return failed ? `The zip of ${photos} couldn't be used` : `The ${photos} are ready to check`;
  }
  const work = layer === undefined ? "photo import" : `photo import for ${layer}`;
  return failed ? `The ${work} failed` : `The ${work} is done`;
}
