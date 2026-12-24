/**
 * Guards unsaved changes while `dirty`:
 * - closing or reloading the tab asks the browser's own question (beforeunload);
 * - a click on an in-app link is held and a dialog asks before leaving.
 *
 * Wouter has no navigation blocker, so links are caught in the capture phase on
 * the document, before React's handlers see the click. What leaves without a link
 * (the command palette, Sign out) asks through `askToLeave`. The browser's back
 * button is not caught.
 */
import { useEffect, useRef, useState } from "react";
import { useLocation } from "wouter";
import { ConfirmDialog } from "./index.tsx";

/** The guards that have something to lose now; each holds what would leave, and asks. */
const guards = new Set<(leave: () => void) => void>();

/**
 * Calls `leave` at once, or once the person has agreed to lose what is unsaved.
 * `to` is where it leads: staying on the same page loses nothing.
 */
export function askToLeave(leave: () => void, to?: string): void {
  const [hold] = guards;
  if (!hold || to === here()) leave();
  else hold(leave);
}

const here = () => `${window.location.pathname}${window.location.search}${window.location.hash}`;

export function useUnsavedChangesGuard(
  dirty: boolean,
  message = "The style has unsaved changes. They are lost if you leave.",
  { title = "Leave without saving?", cancelLabel = "Cancel" } = {},
) {
  const [, navigate] = useLocation();
  const [pending, setPending] = useState<{ leave: () => void } | null>(null);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;

  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    const onClick = (event: MouseEvent) => {
      if (!dirtyRef.current || event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const anchor = (event.target as Element | null)?.closest?.("a[href]");
      if (!(anchor instanceof HTMLAnchorElement) || anchor.target === "_blank") return;
      const url = new URL(anchor.href, window.location.href);
      if (url.origin !== window.location.origin) return;
      const next = `${url.pathname}${url.search}${url.hash}`;
      if (next === here()) return;
      event.preventDefault();
      event.stopPropagation();
      setPending({ leave: () => navigate(next) });
    };
    const hold = (leave: () => void) => setPending({ leave });
    guards.add(hold);
    window.addEventListener("beforeunload", onBeforeUnload);
    document.addEventListener("click", onClick, true);
    return () => {
      guards.delete(hold);
      window.removeEventListener("beforeunload", onBeforeUnload);
      document.removeEventListener("click", onClick, true);
    };
  }, [dirty, navigate]);

  const dialog = (
    <ConfirmDialog
      open={pending !== null}
      onOpenChange={(open) => !open && setPending(null)}
      title={title}
      confirmLabel="Leave"
      cancelLabel={cancelLabel}
      tone="danger"
      onConfirm={() => {
        setPending(null);
        pending?.leave();
      }}
    >
      <p>{message}</p>
    </ConfirmDialog>
  );
  return { dialog };
}
