/**
 * Links and snippets for sharing a map (D-071 to D-073). The viewer lives at
 * /m/{slug}; a key travels in the fragment (`#key=…`), so it never reaches
 * server logs or the Referer header.
 */

export const viewerUrl = (origin: string, slug: string, embed = false) =>
  `${origin}/m/${encodeURIComponent(slug)}${embed ? "?embed=1" : ""}`;

export const keyLink = (origin: string, slug: string, key: string, embed = false) =>
  `${viewerUrl(origin, slug, embed)}#key=${key}`;

const escapeAttribute = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** An `<iframe>` for the viewer in embed mode; `src` is already the full viewer URL. */
export function embedSnippet(src: string, title: string): string {
  return (
    `<iframe src="${escapeAttribute(src)}" title="${escapeAttribute(title)}" ` +
    `width="100%" height="480" style="border:0" loading="lazy" allowfullscreen></iframe>`
  );
}
