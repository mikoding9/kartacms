/**
 * Guards unsaved changes while `dirty`:
 * - closing or reloading the tab asks the browser's own question (beforeunload);
 * - a click on an in-app link is held and a dialog asks before leaving.
 *
 * Wouter has no navigation blocker, so links are caught in the capture phase on
 * the document, before React's handlers see the click. The browser's back
 * button is not caught.
 */
import { useEffect, useRef, useState } from "react";
import { useLocation } from "wouter";
import { ConfirmDialog } from "./index.tsx";

export function useUnsavedChangesGuard(
  dirty: boolean,
  message = "The style has unsaved changes. They are lost if you leave.",
) {
  const [, navigate] = useLocation();
  const [pending, setPending] = useState<string | null>(null);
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
      const here = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      if (next === here) return;
      event.preventDefault();
      event.stopPropagation();
      setPending(next);
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    document.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      document.removeEventListener("click", onClick, true);
    };
  }, [dirty]);

  const dialog = (
    <ConfirmDialog
      open={pending !== null}
      onOpenChange={(open) => !open && setPending(null)}
      title="Leave without saving?"
      confirmLabel="Leave"
      tone="danger"
      onConfirm={() => {
        const target = pending;
        setPending(null);
        if (target) navigate(target);
      }}
    >
      <p>{message}</p>
    </ConfirmDialog>
  );
  return { dialog };
}
