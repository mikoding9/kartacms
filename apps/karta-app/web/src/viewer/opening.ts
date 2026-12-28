/**
 * What a map's page starts before its scripts run, and shows meanwhile. karta-app puts the
 * map's title into the page (server/src/catalogue/pages.ts), and an inline script asks for
 * the style (preload.ts). Both are for the first look only: the dev server has neither.
 */

/** The element that karta-app writes; ViewerApp takes it away. */
const OPENING_ID = "karta-opening";

export const openingShows = (): boolean => document.getElementById(OPENING_ID) !== null;

export function endOpening(): void {
  document.getElementById(OPENING_ID)?.remove();
}

/** The style the page asked for already, once: a later try asks again. */
export function takeEarlyStyle(): Promise<Response> | undefined {
  const page = window as { kartaStyle?: Promise<Response> | undefined };
  const early = page.kartaStyle;
  page.kartaStyle = undefined;
  return early;
}

/** A map that never comes to rest gets Karta's fonts after this long. */
const FONTS_AT_LATEST_MS = 8_000;

/** Karta's fonts, once the map has come to rest: until then they'd hold up its tiles (viewer.css). */
export function fontsAfter(map: { once: (type: "idle", then: () => void) => unknown }): () => void {
  const load = () => document.documentElement.setAttribute("data-fonts", "");
  const timer = setTimeout(load, FONTS_AT_LATEST_MS);
  map.once("idle", load);
  return () => clearTimeout(timer);
}
