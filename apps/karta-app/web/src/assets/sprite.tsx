/**
 * Icons drawn from a sprite set's built 1x sheet: `<spriteUrl>.json` gives each
 * icon's position and size, `<spriteUrl>.png` is the sheet (D-063). Both are
 * public under /pub, so they are fetched without the session or a token.
 * A recolourable icon is a signed distance field (D-149): it is drawn in the
 * text colour, its blurred edge sharpened by the filter in `SdfFilter`.
 */
import useSWR from "swr";
import type { SpriteEntry } from "../api/types.ts";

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

const SDF_FILTER = "karta-sdf-icon";

/**
 * The filter `SpriteIcon` draws distance fields with; render it once on a page
 * that shows icons. spreet's fields have their edge at alpha 0.75 and change by
 * 1/8 per pixel, so a slope of 8 leaves an edge one pixel wide.
 */
export function SdfFilter() {
  return (
    <svg width="0" height="0" className="absolute" aria-hidden="true" focusable="false">
      <filter id={SDF_FILTER} colorInterpolationFilters="sRGB">
        <feComponentTransfer>
          <feFuncA type="linear" slope="8" intercept="-5.5" />
        </feComponentTransfer>
      </filter>
    </svg>
  );
}

/** CSS for one icon of the sheet: the sheet as background (or mask), moved to the icon. */
export function spriteIconStyle(spriteUrl: string, entry: SpriteEntry): React.CSSProperties {
  if (entry.sdf) {
    return {
      width: entry.width,
      height: entry.height,
      backgroundColor: "currentColor",
      maskImage: `url("${spriteUrl}.png")`,
      maskPosition: `-${entry.x}px -${entry.y}px`,
      maskRepeat: "no-repeat",
    };
  }
  return {
    width: entry.width,
    height: entry.height,
    backgroundImage: `url("${spriteUrl}.png")`,
    backgroundPosition: `-${entry.x}px -${entry.y}px`,
    backgroundRepeat: "no-repeat",
  };
}

/**
 * One icon in a square box of `box` px, scaled down if larger. Shows a dashed
 * placeholder when the icon is not in the sheet (yet): a build is pending.
 */
export function SpriteIcon({
  spriteUrl,
  index,
  name,
  box = 32,
}: {
  spriteUrl: string | null;
  index: SpriteIndex | undefined;
  name: string;
  box?: number;
}) {
  const entry = index?.[name];
  if (!spriteUrl || !entry) {
    return (
      <span
        role="img"
        aria-label={`${name} (not in the built sheet yet)`}
        title="Not in the built sheet yet"
        className="inline-block shrink-0 rounded border border-dashed border-neutral-300"
        style={{ width: box, height: box }}
      />
    );
  }
  const scale = Math.min(1, box / Math.max(entry.width, entry.height, 1));
  return (
    <span
      className="inline-flex shrink-0 items-center justify-center overflow-hidden"
      // On the parent: CSS applies an element's filter before its mask.
      style={{ width: box, height: box, ...(entry.sdf ? { filter: `url(#${SDF_FILTER})` } : {}) }}
    >
      <span
        role="img"
        aria-label={name}
        data-testid={`sprite-icon-${name}`}
        className="inline-block shrink-0"
        style={{ ...spriteIconStyle(spriteUrl, entry), transform: `scale(${scale})` }}
      />
    </span>
  );
}
