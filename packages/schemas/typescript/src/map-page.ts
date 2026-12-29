/**
 * The parts of a map's page (D-203) that both the visitor's page and the editor
 * need, without the validator of map-design.ts: the types are its own.
 *
 * Licensed MIT, like the rest of this package.
 */
import type { MapDesign, PageBlock, PageDesign, PagePanel, PanelPlace } from "./map-design.ts";

export type * from "./map-design.ts";

/** Below this width of the page (not of the window) it is a phone's, in CSS pixels. */
export const PHONE_WIDTH = 640;

/** Where the page is: panels and blocks say in which of them they show. */
export interface PageScreen {
  phone: boolean;
  embed: boolean;
}

export const isDocked = (place: PanelPlace): boolean => place.startsWith("dock-");

type Shown = Pick<PageBlock, "show">;

/** Neither on wide screens nor on phones, which also hides it in embeds unless `embed` says true. */
const onNoScreen = ({ show }: Shown) => show?.desktop === false && show.phone === false;

/** In embeds and nowhere else, on every width: `embed: true` with both screens off (D-203). */
export const onlyInEmbeds = (item: Shown): boolean => onNoScreen(item) && item.show?.embed === true;

export const showsNowhere = (item: Shown): boolean => onNoScreen(item) && !onlyInEmbeds(item);

export function showsOn({ show }: Shown, { phone, embed }: PageScreen): boolean {
  if (embed && show?.embed === false) return false;
  if (embed && onlyInEmbeds({ show })) return true;
  return (phone ? show?.phone : show?.desktop) !== false;
}

/** Blocks that are controls of the map, which stay beside it on a phone. */
const ON_THE_MAP: ReadonlySet<PageBlock["type"]> = new Set(["tools", "scale"]);

/** Whether the panel goes into the sheet that a phone shows from below. */
export function inSheet(panel: PagePanel): boolean {
  if (panel.phone === "place") return false;
  return panel.phone === "sheet" || !panel.blocks.every((block) => ON_THE_MAP.has(block.type));
}

/** Whether it filters the map it stands on (D-213): `#filter=…` and nothing before it. */
export const filtersThisMap = (address: string) => /^\s*#filter=/.test(address);

/** A path on this site, or `#filter=…` for the map itself; null for any other address. */
export function addressHere(address: string): string | null {
  const text = address.trim();
  // Browsers drop these from an address: `/`, a tab and `/x.org` would leave the site.
  if (/[\t\r\n]/.test(text)) return null;
  return /^\/(?![/\\])/.test(text) || filtersThisMap(text) ? text : null;
}

/**
 * An address a button or a picture may lead to; null for any other, such as
 * `javascript:`. A path stays on this site.
 */
export function safeAddress(address: string): string | null {
  const text = address.trim();
  if (addressHere(text) !== null) return text;
  return /^(?:https?:\/\/[^\s/\\?#]|mailto:[^\s]|tel:[^\s])/i.test(text) ? text : null;
}

/** Whether it has a page of its own. */
export const hasPage = (design: MapDesign | null | undefined): design is PageDesign =>
  design?.panels !== undefined;

const UPLOADED = "upload:";

/** The ids of the uploaded fonts a design's texts use. */
export function uploadedFonts(design: MapDesign | null | undefined): Set<string> {
  const looks = [
    design?.look,
    ...(design?.panels ?? []).flatMap((p) => [p.look, ...p.blocks.map((b) => b.look)]),
  ];
  const fonts = looks.flatMap((look) => [look?.font, look?.headingFont]);
  return new Set(
    fonts.flatMap((font) => (font?.startsWith(UPLOADED) ? [font.slice(UPLOADED.length)] : [])),
  );
}

/** The names of the pictures a design shows. */
export function picturesOf(design: MapDesign | null | undefined): Set<string> {
  const names = new Set<string>();
  for (const panel of design?.panels ?? []) {
    for (const block of panel.blocks) {
      if (block.type === "picture" && block.image) names.add(block.image);
    }
  }
  return names;
}
