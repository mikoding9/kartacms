/**
 * The draft with undo and redo (D-202). Changes to the same thing that follow
 * each other quickly, such as typing a title or dragging a slider, are one step.
 */
import { useCallback, useRef, useState } from "react";

export const MAX_STEPS = 100;
/** A change of the same thing within this time joins the step before it. */
export const JOIN_MS = 800;

interface History<T> {
  past: T[];
  present: T;
  future: T[];
}

export interface DraftHistory<T> {
  draft: T;
  /** `what` names what changes; without it the change is always a step of its own. */
  change: (next: (current: T) => T, what?: string) => void;
  /** Takes a draft that isn't an edit, such as what the server saved: no step. */
  replace: (next: T) => void;
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
}

export function useDraftHistory<T>(initial: () => T): DraftHistory<T> {
  const [history, setHistory] = useState<History<T>>(() => ({
    past: [],
    present: initial(),
    future: [],
  }));
  const last = useRef<{ what: string | undefined; at: number }>({ what: undefined, at: 0 });

  const change = useCallback((next: (current: T) => T, what?: string) => {
    const now = Date.now();
    const joins =
      what !== undefined && last.current.what === what && now - last.current.at < JOIN_MS;
    last.current = { what, at: now };
    setHistory(({ past, present, future }) => {
      const value = next(present);
      if (Object.is(value, present)) return { past, present, future };
      if (joins && past.length > 0) return { past, present: value, future: [] };
      return { past: [...past, present].slice(-MAX_STEPS), present: value, future: [] };
    });
  }, []);

  const replace = useCallback((next: T) => {
    last.current = { what: undefined, at: 0 };
    setHistory((current) => ({ ...current, present: next }));
  }, []);

  const undo = useCallback(() => {
    last.current = { what: undefined, at: 0 };
    setHistory((current) => {
      const previous = current.past.at(-1);
      if (previous === undefined) return current;
      return {
        past: current.past.slice(0, -1),
        present: previous,
        future: [current.present, ...current.future],
      };
    });
  }, []);

  const redo = useCallback(() => {
    last.current = { what: undefined, at: 0 };
    setHistory((current) => {
      const [next, ...future] = current.future;
      if (next === undefined) return current;
      return { past: [...current.past, current.present], present: next, future };
    });
  }, []);

  return {
    draft: history.present,
    change,
    replace,
    undo,
    redo,
    canUndo: history.past.length > 0,
    canRedo: history.future.length > 0,
  };
}
