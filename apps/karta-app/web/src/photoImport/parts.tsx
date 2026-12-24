/** Pieces the steps of an import share (D-190). */
import {
  createContext,
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useSWRConfig } from "swr";
import { formatDateTime } from "../activity/shared.tsx";
import { api } from "../api/client.ts";
import { filesText } from "../attachments/files.ts";
import { cx } from "../layers/shared.tsx";
import { Button, ConfirmDialog } from "../ui/index.tsx";
import { toast } from "../ui/toast.tsx";
import { importKey, reloadAttachments } from "./api.ts";
import { importMessage } from "./messages.ts";
import type { PhotoImport } from "./types.ts";

/** Set when a step leads to another address: the next step shown takes the focus. */
export const FocusNext = createContext<RefObject<boolean>>({ current: false });

/** What had the focus went away. */
const isFocusLost = () => !document.activeElement || document.activeElement === document.body;

/** Brings a focus that got lost with a change to the heading of what came instead. */
export function useFocusOnChange(value: unknown, headingRef: RefObject<HTMLHeadingElement | null>) {
  const seen = useRef(value);
  useEffect(() => {
    if (seen.current === value) return;
    seen.current = value;
    if (isFocusLost()) headingRef.current?.focus();
  }, [value, headingRef]);
}

const STEPS = ["Choose a zip", "Check", "Add"];

/** One step: a card whose heading takes the focus when the step before it went away. */
export function Step({
  step,
  title,
  headingRef,
  children,
}: {
  /** 0 to 2; null once it is over. */
  step: number | null;
  title: string;
  headingRef: RefObject<HTMLHeadingElement | null>;
  children: ReactNode;
}) {
  const id = useId();
  const focusNext = useContext(FocusNext);
  useEffect(() => {
    if (!focusNext.current) return;
    focusNext.current = false;
    headingRef.current?.focus();
  }, [focusNext, headingRef]);
  return (
    <>
      {step !== null && (
        <ol
          aria-label="Steps"
          className="mb-4 flex flex-wrap gap-x-5 gap-y-1 text-sm text-neutral-600"
        >
          {STEPS.map((label, index) => (
            <li
              key={label}
              aria-current={index === step ? "step" : undefined}
              className={cx(index === step && "font-semibold text-neutral-900")}
            >
              {index + 1}. {label}
            </li>
          ))}
        </ol>
      )}
      <section
        aria-labelledby={id}
        className="rounded-lg border border-neutral-200 bg-surface p-4 sm:p-5"
      >
        <h2
          id={id}
          ref={headingRef}
          tabIndex={-1}
          className="mb-4 text-base font-semibold break-words text-neutral-900 outline-none"
        >
          {title}
        </h2>
        {children}
      </section>
    </>
  );
}

/** Undo with its question: what goes, what stays, and until when it can be done. */
export function UndoButton({
  layerId,
  item,
  label = "Undo",
  focusAfter,
}: {
  layerId: string;
  item: PhotoImport;
  label?: string;
  /** Where the focus goes once this button is gone. */
  focusAfter?: () => HTMLElement | null;
}) {
  const { mutate } = useSWRConfig();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const undone = useRef(false);

  async function undo() {
    setBusy(true);
    try {
      const { removed } = await api<{ removed: number }>(`${importKey(layerId, item.id)}/undo`, {
        method: "POST",
      });
      undone.current = true;
      toast.success(
        removed === 0
          ? "The import was undone. Nothing of it was left to remove."
          : `The import was undone: ${filesText(removed)} removed.`,
      );
    } catch (caught) {
      toast.error(importMessage(caught), "The import could not be undone");
    } finally {
      setBusy(false);
      setAsking(false);
      void reloadAttachments(mutate, layerId);
    }
  }

  return (
    <>
      <Button aria-label={`${label}: ${item.filename}`} onClick={() => setAsking(true)}>
        {label}
      </Button>
      <ConfirmDialog
        open={asking}
        onOpenChange={(open) => !open && !busy && setAsking(false)}
        title="Undo this import?"
        confirmLabel="Undo the import"
        tone="danger"
        busy={busy}
        finalFocus={() => (undone.current && focusAfter?.()) || true}
        onConfirm={() => void undo()}
      >
        <div className="space-y-2">
          <p>
            This import added {filesText(item.counts.added)}. Those still there are removed from
            their features. Everything else stays.
          </p>
          {item.undoUntil && <p>You can do this until {formatDateTime(item.undoUntil)}.</p>}
        </div>
      </ConfirmDialog>
    </>
  );
}
