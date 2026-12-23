/**
 * Previews of a sprite set's icons, drawn from the SVGs as uploaded so they are
 * sharp at any size (D-149). Maps use the built sheet instead; its public index,
 * `<spriteUrl>.json`, says which icons are in it, and whether they are
 * recolourable.
 */
import useSWR from "swr";
import type { Icon, SpriteEntry, SpriteSet } from "../api/types.ts";

export type SpriteIndex = Record<string, SpriteEntry>;

async function fetchJson(url: string): Promise<SpriteIndex> {
  const response = await fetch(url, { credentials: "omit" });
  if (!response.ok) throw new Error(`Sprite index request failed (${response.status}).`);
  return (await response.json()) as SpriteIndex;
}

/** The 1x sheet's index of a built set, or undefined while loading or when not built. */
export function useSpriteIndex(spriteUrl: string | null) {
  return useSWR<SpriteIndex, Error>(spriteUrl ? `${spriteUrl}.json` : null, fetchJson, {
    revalidateOnFocus: false,
  });
}

export const iconSvgUrl = (setId: string, iconId: string) =>
  `/api/sprite-sets/${setId}/icons/${iconId}/svg`;

/**
 * One icon in a square box of `box` px. A recolourable icon is a mask filled
 * with the text colour, as a style would colour it; others show their own
 * colours. An icon that is not in the built sheet yet is dimmed and marked.
 */
export function SpriteIcon({
  set,
  icon,
  index,
  box = 32,
}: {
  set: Pick<SpriteSet, "id" | "sdf" | "spriteUrl">;
  icon: Pick<Icon, "id" | "name">;
  index: SpriteIndex | undefined;
  box?: number;
}) {
  const entry = index?.[icon.name];
  const pending = set.spriteUrl === null || (index !== undefined && !entry);
  // As built when it is, so the preview matches the map.
  const recolourable = entry ? entry.sdf === true : set.sdf;
  const url = iconSvgUrl(set.id, icon.id);
  const size = Math.round(box * 0.75);
  const label = pending ? `${icon.name} (not in the built sheet yet)` : icon.name;
  return (
    <span
      className="relative inline-flex shrink-0 items-center justify-center"
      title={pending ? "Not in the built sheet yet: maps cannot show it" : undefined}
      // `auto` leaves icons off screen unloaded: a set can hold hundreds.
      style={{ width: box, height: box, contentVisibility: "auto" }}
    >
      {recolourable ? (
        <span
          role="img"
          aria-label={label}
          data-testid={`sprite-icon-${icon.name}`}
          className={pending ? "opacity-50" : undefined}
          style={{
            width: size,
            height: size,
            backgroundColor: "currentColor",
            mask: `url("${url}") center / contain no-repeat`,
          }}
        />
      ) : (
        <img
          src={url}
          alt={label}
          loading="lazy"
          data-testid={`sprite-icon-${icon.name}`}
          className={pending ? "object-contain opacity-50" : "object-contain"}
          style={{ width: size, height: size }}
        />
      )}
      {pending && (
        <span
          aria-hidden="true"
          className="absolute top-0 right-0 size-2 rounded-full bg-amber-500"
        />
      )}
    </span>
  );
}
