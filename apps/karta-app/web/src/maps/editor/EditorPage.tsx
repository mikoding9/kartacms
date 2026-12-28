/**
 * The visitor's page around the editor's map (D-203): the same panels and blocks,
 * drawn from the draft. It shows while its layout is being worked on; otherwise the
 * map has the whole room. The tree stays the same, so the map is never drawn anew.
 *
 * The page's controls do nothing here (`inert`): a click chooses the part.
 */
import { PageContext, type PageData } from "../../page/context.ts";
import "../../page/page.css";
import { lazy, type ReactNode, type RefObject, Suspense } from "react";
import { cx } from "../../layers/shared.tsx";
import { fetchFont } from "../../page/hooks.ts";
import { usePageLook } from "../../page/usePageLook.ts";

const parts = () => import("../../page/parts.tsx");
const PageDock = lazy(() => parts().then((m) => ({ default: m.PageDock })));
const PageAnchors = lazy(() => parts().then((m) => ({ default: m.PageAnchors })));
const PageSheet = lazy(() => parts().then((m) => ({ default: m.PageSheet })));

const loadFont = (id: string) => fetchFont("/api/", id, undefined, fetch);

export function EditorPage({
  page,
  rootRef,
  framed,
  phone,
  drawerOpen,
  behind,
  editing,
  children,
}: {
  /** Null: only the map. */
  page: PageData | null;
  rootRef: RefObject<HTMLDivElement | null>;
  /** In a frame beside the editor's own controls, as large as the room they leave. */
  framed: boolean;
  phone: boolean;
  drawerOpen: boolean;
  /** The colour behind the map, also when it has no page of its own (D-230). */
  behind?: string | undefined;
  /** What lies over the page while it is arranged. */
  editing?: ReactNode;
  /** The map. */
  children: ReactNode;
}) {
  const look = usePageLook(page?.design ?? null, loadFont, page?.picture, behind);
  const slot = (content: ReactNode) =>
    page && (
      <div inert className="contents">
        <Suspense>{content}</Suspense>
      </div>
    );
  return (
    <div
      className={cx(
        "absolute flex items-center justify-center",
        framed
          ? cx(
              "inset-x-2 top-28 bottom-16 md:top-16 md:bottom-3 md:left-3",
              drawerOpen ? "md:right-[30rem]" : "md:right-[4.5rem]",
            )
          : "inset-0",
      )}
    >
      <PageContext value={page}>
        <div
          className={cx(
            "karta-frame",
            // Visitors never get the panel's dark theme.
            framed && "light rounded-lg shadow-lg ring-1 ring-neutral-300",
            // The map's own scale and buttons are the editor's, not the page's.
            framed &&
              "[&_.maplibregl-ctrl-bottom-left]:hidden [&_.maplibregl-ctrl-bottom-right_.maplibregl-ctrl-group]:hidden",
            framed && phone ? "h-full max-h-[50rem] w-[24.375rem] max-w-full" : "h-full w-full",
          )}
        >
          <div
            ref={rootRef}
            style={look}
            data-screen={phone ? "phone" : "desktop"}
            className="karta-page relative flex h-full w-full flex-col overflow-hidden"
          >
            {slot(<PageDock side="dock-top" />)}
            <div className="flex min-h-0 flex-1">
              {slot(<PageDock side="dock-left" />)}
              <div className="karta-map relative min-w-0 flex-1 [container-type:size]">
                {children}
                {slot(<PageAnchors />)}
              </div>
              {slot(<PageDock side="dock-right" />)}
            </div>
            {slot(<PageDock side="dock-bottom" />)}
            {phone && slot(<PageSheet startOpen />)}
            {editing}
          </div>
        </div>
      </PageContext>
    </div>
  );
}
