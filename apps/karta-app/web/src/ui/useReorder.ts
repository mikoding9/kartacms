/**
 * Reordering a list by drag and drop or the keyboard, for the map editor's layers
 * and a layer's fields. A row is dragged by its handle only, so the text and
 * controls in it stay usable; Alt+ArrowUp/Down on a row moves it, except from a
 * field where those keys have their own meaning. After a keyboard move the focus
 * stays on the control that was used, or goes to the handle once that is disabled.
 * The caller draws `announcement` in a polite live region.
 */
import { type DragEvent, type KeyboardEvent, useEffect, useRef, useState } from "react";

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
  const listRef = useRef<E>(null);
  const [announcement, setAnnouncement] = useState("");
  const [dragging, setDragging] = useState<string | null>(null);
  const [armed, setArmed] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [refocus, setRefocus] = useState<{ id: string; element: Element | null } | null>(null);

  // The handlers read the latest state, so a memoised row can keep old ones.
  const latest = useRef({ ids, titleOf, onMove, dragging, dropTarget });
  latest.current = { ids, titleOf, onMove, dragging, dropTarget };

  // React re-orders the rows after a move, which can drop the focus; put it back.
  useEffect(() => {
    if (!refocus) return;
    const { id, element } = refocus;
    const handle = listRef.current?.querySelector<HTMLElement>(`[data-handle="${CSS.escape(id)}"]`);
    const usable =
      element instanceof HTMLElement &&
      element.isConnected &&
      !element.matches(":disabled, [aria-disabled=true]") &&
      handle?.closest("li")?.contains(element);
    (usable ? element : handle)?.focus();
    setRefocus(null);
  }, [refocus]);

  const moveTo = (id: string, to: number) => {
    const { ids, titleOf, onMove } = latest.current;
    const from = ids.indexOf(id);
    const target = Math.max(0, Math.min(ids.length - 1, to));
    if (from < 0 || target === from) return false;
    onMove(id, target);
    setAnnouncement(`${titleOf(id)} moved to position ${target + 1} of ${ids.length}.`);
    return true;
  };

  /** Moves a row from the keyboard or a button, keeping the focus in it. */
  const move = (id: string, to: number) => {
    if (moveTo(id, to)) setRefocus({ id, element: document.activeElement });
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
    move,
    /** Whether the row can be dragged now: its handle is held. */
    isArmed: (id: string) => armed === id,
    isDragging: (id: string) => dragging === id,
    isDropTarget: (id: string) => dropTarget === id && dragging !== null && dragging !== id,
    /** For the row (an `<li>`). */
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
        const { dragging, ids } = latest.current;
        // Something else, such as text dropped into one of the row's fields.
        if (dragging === null) return;
        event.preventDefault();
        if (dragging !== id) moveTo(dragging, ids.indexOf(id));
        stop();
      },
      onKeyDown: (event: KeyboardEvent) => {
        if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
        if ((event.target as HTMLElement).closest("input, select, textarea")) return;
        event.preventDefault();
        move(id, latest.current.ids.indexOf(id) + (event.key === "ArrowUp" ? -1 : 1));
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
