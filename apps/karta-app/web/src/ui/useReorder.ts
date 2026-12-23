/**
 * Reordering a list by drag and drop or the keyboard, for a layer's fields
 * and, in groups, the map editor's layers. A row is dragged by its handle only, so the text and
 * controls in it stay usable; Alt+ArrowUp/Down on a row moves it, except from a
 * field where those keys have their own meaning. After a keyboard move the focus
 * stays on the control that was used, or goes to the handle once that is disabled.
 * The caller draws `announcement` in a polite live region.
 */
import { type DragEvent, type KeyboardEvent, useEffect, useRef, useState } from "react";

/** Moves are functions that make the change and say what happened; null when nothing moved. */
type Moved = string | null;

/**
 * The same for rows that don't form one flat list, such as layers in groups: the
 * caller works out where a step or a drop leads. Rows are found by their handle.
 */
export function useReorderRows<E extends HTMLElement>(moves: {
  /** One place up (-1) or down (1). */
  step: (id: string, by: -1 | 1) => Moved;
  /** The row was dropped on another one. */
  drop: (id: string, targetId: string) => Moved;
}) {
  const listRef = useRef<E>(null);
  const [announcement, setAnnouncement] = useState("");
  const [dragging, setDragging] = useState<string | null>(null);
  const [armed, setArmed] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [refocus, setRefocus] = useState<{
    id: string;
    element: Element | null;
    label: string | null;
  } | null>(null);

  // The handlers read the latest state, so a memoised row can keep old ones.
  const latest = useRef({ moves, dragging, dropTarget });
  latest.current = { moves, dragging, dropTarget };

  // React re-orders the rows after a move, which can drop the focus; put it back.
  useEffect(() => {
    if (!refocus) return;
    const { id, element, label } = refocus;
    const handle = listRef.current?.querySelector<HTMLElement>(`[data-handle="${CSS.escape(id)}"]`);
    const row = handle?.closest("li");
    // A row that went into another list was drawn anew: find the same control in it.
    const same =
      element?.isConnected || !label
        ? element
        : row?.querySelector(`[aria-label="${CSS.escape(label)}"]`);
    const usable =
      same instanceof HTMLElement &&
      same.isConnected &&
      !same.matches(":disabled, [aria-disabled=true]") &&
      row?.contains(same);
    (usable ? same : handle)?.focus();
    setRefocus(null);
  }, [refocus]);

  /** Keeps the focus on the control in use while the row moves, or puts it on the row's handle. */
  const keepFocus = (id: string) => {
    const element = document.activeElement;
    setRefocus({ id, element, label: element?.getAttribute("aria-label") ?? null });
  };

  /** Makes a move from the keyboard or a button, keeping the focus in the row. */
  const run = (id: string, moved: Moved) => {
    if (moved === null) return;
    setAnnouncement(moved);
    keepFocus(id);
  };

  const stop = () => {
    setDragging(null);
    setArmed(null);
    setDropTarget(null);
  };

  return {
    listRef,
    announcement,
    setAnnouncement,
    keepFocus,
    run,
    step: (id: string, by: -1 | 1) => run(id, latest.current.moves.step(id, by)),
    /** Whether the row can be dragged now: its handle is held. */
    isArmed: (id: string) => armed === id,
    isDragging: (id: string) => dragging === id,
    isDropTarget: (id: string) => dropTarget === id && dragging !== null && dragging !== id,
    /** For the row (an `<li>`, or a part of one). */
    rowProps: (id: string) => ({
      draggable: armed === id,
      onDragStart: (event: DragEvent) => {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", id);
        setDragging(id);
      },
      onDragEnd: stop,
      onDragOver: (event: DragEvent) => {
        if (latest.current.dragging === null) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        if (latest.current.dropTarget !== id) setDropTarget(id);
      },
      onDrop: (event: DragEvent) => {
        const { dragging, moves } = latest.current;
        // Something else, such as text dropped into one of the row's fields.
        if (dragging === null) return;
        event.preventDefault();
        const moved = dragging === id ? null : moves.drop(dragging, id);
        if (moved !== null) setAnnouncement(moved);
        stop();
      },
      onKeyDown: (event: KeyboardEvent) => {
        if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
        if ((event.target as HTMLElement).closest("input, select, textarea")) return;
        event.preventDefault();
        run(id, latest.current.moves.step(id, event.key === "ArrowUp" ? -1 : 1));
      },
    }),
    /** For the row's handle. */
    handleProps: (id: string) => ({
      "data-handle": id,
      onPointerDown: () => setArmed(id),
      onPointerUp: () => setArmed(null),
    }),
  };
}

/** One flat list. */
export function useReorder<E extends HTMLElement>({
  ids,
  titleOf,
  onMove,
}: {
  /** The rows as shown, top first. */
  ids: readonly string[];
  /** Names a row in the announcement. */
  titleOf: (id: string) => string;
  /** Move the row to this position, counted from the top. */
  onMove: (id: string, to: number) => void;
}) {
  const latest = useRef({ ids, titleOf, onMove });
  latest.current = { ids, titleOf, onMove };

  const moveTo = (id: string, to: number): Moved => {
    const { ids, titleOf, onMove } = latest.current;
    const from = ids.indexOf(id);
    const target = Math.max(0, Math.min(ids.length - 1, to));
    if (from < 0 || target === from) return null;
    onMove(id, target);
    return `${titleOf(id)} moved to position ${target + 1} of ${ids.length}.`;
  };

  const {
    run,
    step: _step,
    ...rows
  } = useReorderRows<E>({
    step: (id, by) => moveTo(id, latest.current.ids.indexOf(id) + by),
    drop: (id, targetId) => moveTo(id, latest.current.ids.indexOf(targetId)),
  });
  return { ...rows, move: (id: string, to: number) => run(id, moveTo(id, to)) };
}
