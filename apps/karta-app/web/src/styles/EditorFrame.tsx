/**
 * The frame both style editors share (vector and raster): a toolbar across the
 * top, then the controls and the live preview side by side, half each, from the
 * `lg` width up. Below that the map is on top. The preview stays in view while
 * the controls scroll.
 *
 * The controls' column is a size container: grids inside it use `@sm:`/`@md:`,
 * because its width depends on the sidebar as well as the window.
 */
import { type ReactNode, Suspense } from "react";
import { Button, Spinner } from "../ui/index.tsx";

export interface EditorSave {
  onDiscard: () => void;
  canDiscard: boolean;
  onSave: () => void;
  canSave: boolean;
  saving: boolean;
}

export function EditorFrame({
  modeSwitch,
  status,
  save,
  menu,
  map,
  mapNote,
  children,
}: {
  modeSwitch: ReactNode;
  /** Says there are unsaved changes, and what saving them does. */
  status?: string | undefined;
  /** Discard and Save; left out when the style is read-only. */
  save?: EditorSave | undefined;
  /** The style's "⋯" menu. */
  menu?: ReactNode;
  /** The preview map; it may load lazily. */
  map: ReactNode;
  mapNote: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        {modeSwitch}
        {status && (
          <p role="status" className="min-w-0 text-xs text-amber-800">
            {status}
          </p>
        )}
        {(save || menu) && (
          <div className="ml-auto flex items-center gap-2">
            {save && (
              <>
                <Button onClick={save.onDiscard} disabled={!save.canDiscard || save.saving}>
                  Discard
                </Button>
                <Button
                  variant="primary"
                  onClick={save.onSave}
                  busy={save.saving}
                  disabled={!save.canSave}
                >
                  Save style
                </Button>
              </>
            )}
            {menu}
          </div>
        )}
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <div className="@container order-2 min-w-0 space-y-4 lg:order-1">{children}</div>
        <div className="order-1 min-w-0 lg:order-2">
          <div className="lg:sticky lg:top-4">
            {/* 23rem: what is above the map (the page header, both tab rows and the
                toolbar) and the note and padding below, so the map fits the window unscrolled. */}
            <div className="h-80 overflow-hidden rounded-lg border border-neutral-200 bg-surface lg:h-[max(28rem,calc(100dvh-23rem))]">
              <Suspense
                fallback={
                  <div className="flex h-full items-center justify-center">
                    <Spinner label="Loading map" />
                  </div>
                }
              >
                {map}
              </Suspense>
            </div>
            <p className="mt-2 text-xs text-neutral-500">{mapNote}</p>
          </div>
        </div>
      </div>
    </div>
  );
}
