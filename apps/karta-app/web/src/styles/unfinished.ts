/**
 * Numbers that are being typed in the style form and aren't in the style yet
 * (D-233): it keeps the ones from before until a field is left with the whole
 * list in order, or Enter is pressed.
 */
import { createContext } from "react";
import { closeToast, toast } from "../ui/toast.tsx";

export const Unfinished = createContext<{
  /** Counts how often the draft was replaced from outside (Discard, undo): what was typed goes. */
  loads: number;
  onTyping: (typing: boolean) => void;
}>({ loads: 0, onTyping: () => {} });

/** The message that nothing was saved, while it is on screen. */
let told: string | null = null;

/**
 * Brings the first number that is wrong into view, where its message is, and
 * says that nothing was saved (`title`). False when there is none, so that a
 * save can go on.
 */
export function showUnfinished(title: string): boolean {
  const field = document.querySelector<HTMLElement>('[data-point][aria-invalid="true"]');
  if (!field) return false;
  field.focus({ preventScroll: true });
  field.scrollIntoView?.({ block: "center" });
  forgetUnfinished();
  told = toast.error("A number isn't right yet. Its field says why.", title);
  return true;
}

/** The number was put right, or left behind with its form: the message is no longer true. */
export function forgetUnfinished(): void {
  if (told !== null) closeToast(told);
  told = null;
}
