import type { MapDesign } from "@karta/job-types/map-page";
import { type CSSProperties, useEffect, useMemo } from "react";
import { useFonts } from "./fonts.ts";
import { lookStyle } from "./look.ts";

/** What the page's element gets, with the fonts and the own CSS loaded beside it. */
export function usePageLook(
  design: MapDesign | null,
  loadFont: (id: string) => Promise<ArrayBuffer>,
): CSSProperties {
  useFonts(design, loadFont);
  const css = design?.css?.trim() ? design.css : null;
  useEffect(() => {
    if (!css) return;
    let off = () => {};
    let gone = false;
    import("./ownCss.ts").then(
      ({ applyCss }) => {
        if (!gone) off = applyCss(css);
      },
      () => {},
    );
    return () => {
      gone = true;
      off();
    };
  }, [css]);
  return useMemo(() => lookStyle(design?.look), [design?.look]);
}
