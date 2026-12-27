import { type MapDesign, picturesOf } from "@karta/job-types/map-page";
import { type CSSProperties, useEffect, useMemo, useRef } from "react";
import type { PageData } from "./context.ts";
import { useFonts } from "./fonts.ts";
import { lookStyle } from "./look.ts";

/** What the page's element gets, with the fonts and the own CSS loaded beside it. */
export function usePageLook(
  design: MapDesign | null,
  loadFont: (id: string) => Promise<ArrayBuffer>,
  /** Where the page's pictures are, which its CSS may show too. */
  picture: PageData["picture"] | undefined,
  /** The colour behind the map (D-230); the design's own unless the caller holds another. */
  behind: string | undefined = design?.scene?.background,
): CSSProperties {
  useFonts(design, loadFont);
  const css = design?.css?.trim() ? design.css : null;
  const pictures = css ? [...picturesOf(design)].join() : "";
  const latest = useRef(picture);
  latest.current = picture;
  useEffect(() => {
    if (!css) return;
    let off = () => {};
    let gone = false;
    import("./ownCss.ts").then(
      ({ applyCss }) => {
        const find = (name: string) => latest.current?.(name) ?? Promise.reject(new Error(name));
        if (!gone) off = applyCss(css, new Set(pictures.split(",").filter(Boolean)), find);
      },
      () => {},
    );
    return () => {
      gone = true;
      off();
    };
  }, [css, pictures]);
  return useMemo(
    () => ({ ...lookStyle(design?.look), ...(behind ? { "--karta-behind": behind } : {}) }),
    [design?.look, behind],
  );
}
