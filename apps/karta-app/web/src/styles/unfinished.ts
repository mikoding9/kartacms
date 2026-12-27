/**
 * Numbers that are being typed in the style form and aren't in the style yet
 * (D-233): it keeps the ones from before until a field is left with the whole
 * list in order, or Enter is pressed.
 */
import { createContext } from "react";

export const Unfinished = createContext<{
  /** Counts how often the draft was replaced from outside (Discard, undo): what was typed goes. */
  loads: number;
  onTyping: (typing: boolean) => void;
}>({ loads: 0, onTyping: () => {} });

/**
 * Brings the first number that is wrong into view, where its message is.
 * False when there is none, so that a save can go on.
 */
export function showUnfinished(): boolean {
  const field = document.querySelector<HTMLElement>('[data-point][aria-invalid="true"]');
  if (!field) return false;
  field.focus({ preventScroll: true });
  field.scrollIntoView?.({ block: "center" });
  return true;
}
