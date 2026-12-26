/** What a stored or sent design (D-202) must hold beyond its schema. */
import { type MapDesign, MapDesignSchema } from "@karta/job-types/map-design";
import { safeAddress } from "@karta/job-types/map-page";

/** The first address in a design that nothing may lead to, such as `javascript:`; null for none. */
export function badAddress(design: MapDesign): string | null {
  for (const block of (design.panels ?? []).flatMap((panel) => panel.blocks)) {
    const address =
      block.type === "picture"
        ? block.href
        : block.type === "button" && block.action.type === "link"
          ? block.action.href
          : undefined;
    if (address !== undefined && safeAddress(address) === null) return address;
  }
  return null;
}

/** Whether a design kept earlier could still be saved today. */
export function readableDesign(design: unknown): boolean {
  if (design === null) return true;
  const parsed = MapDesignSchema.safeParse(design);
  return parsed.success && badAddress(parsed.data) === null;
}
