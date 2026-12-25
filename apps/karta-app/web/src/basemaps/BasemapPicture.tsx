/**
 * What a basemap looks like (D-198): the picture taken when it was saved, or the bundled
 * one of a basemap that every install starts with, or a placeholder.
 */
import { useState } from "react";
import { LuGlobe } from "react-icons/lu";
import type { Basemap } from "../api/types.ts";
import { cx } from "../layers/shared.tsx";
import dark from "./dark.webp";
import liberty from "./liberty.webp";
import positron from "./positron.webp";

/** By address, so a renamed one keeps its picture and a changed one loses it. */
const BUNDLED: Record<string, string> = {
  "https://tiles.openfreemap.org/styles/liberty": liberty,
  "https://tiles.openfreemap.org/styles/positron": positron,
  "https://tiles.openfreemap.org/styles/dark": dark,
};

export const basemapPicture = (
  basemap: Pick<Basemap, "url" | "thumbnailUrl">,
): string | undefined => basemap.thumbnailUrl ?? BUNDLED[basemap.url];

export function BasemapPicture({
  basemap,
  className,
}: {
  basemap: Pick<Basemap, "url" | "thumbnailUrl">;
  className?: string;
}) {
  const url = basemapPicture(basemap);
  const [failed, setFailed] = useState<string>();
  return (
    <div
      className={cx(
        "relative flex items-center justify-center overflow-hidden bg-neutral-100",
        className,
      )}
    >
      {url && url !== failed ? (
        <img
          src={url}
          alt=""
          loading="lazy"
          decoding="async"
          onError={() => setFailed(url)}
          className="absolute inset-0 h-full w-full object-cover"
        />
      ) : (
        <LuGlobe
          data-testid="basemap-placeholder"
          aria-hidden
          className="size-1/4 text-neutral-400"
        />
      )}
    </div>
  );
}

/** The picture beside a basemap's name in a list to pick from. */
export const optionPicture = (basemap: Pick<Basemap, "url" | "thumbnailUrl"> | undefined) =>
  basemap && <BasemapPicture basemap={basemap} className="h-10 w-16 shrink-0 rounded" />;
