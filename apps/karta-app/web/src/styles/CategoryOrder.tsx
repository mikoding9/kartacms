/**
 * The categories in one narrow list, to put them in order: by dragging, with
 * the arrows, or with Alt+Arrow. Apart from their colours, so that fifty rows
 * have two buttons each and not four.
 */
import { LuArrowDown, LuArrowUp, LuGripVertical } from "react-icons/lu";
import { cx } from "../layers/shared.tsx";
import { IconButton } from "../ui/index.tsx";
import { useReorder } from "../ui/useReorder.ts";
import type { Category } from "./model.ts";

export function CategoryOrder({
  categories,
  onMove,
}: {
  categories: readonly Category[];
  onMove: (from: number, to: number) => void;
}) {
  const ids = categories.map(({ value }) => String(value));
  const reorder = useReorder<HTMLOListElement>({
    ids,
    titleOf: (id) => `“${id}”`,
    onMove: (id, to) => onMove(ids.indexOf(id), to),
  });
  return (
    <div className="space-y-1">
      <ol
        ref={reorder.listRef}
        aria-label="Order of the categories"
        className="max-h-96 divide-y divide-neutral-100 overflow-y-auto rounded-md border border-neutral-200"
      >
        {categories.map(({ color }, index) => {
          const id = ids[index] as string;
          return (
            <li
              key={id}
              {...reorder.rowProps(id)}
              className={cx(
                "flex items-center gap-2 bg-surface px-1 py-0.5",
                reorder.isDropTarget(id) && "ring-2 ring-primary-500 ring-inset",
                reorder.isDragging(id) && "opacity-50",
              )}
            >
              <IconButton
                label={`Reorder “${id}”`}
                {...reorder.handleProps(id)}
                className="cursor-grab p-1 text-neutral-400 hover:bg-transparent hover:text-neutral-700"
              >
                <LuGripVertical className="size-4" aria-hidden />
              </IconButton>
              <span
                aria-hidden
                className="size-4 shrink-0 rounded-sm border border-black/15"
                style={{ background: color }}
              />
              <span title={id} className="min-w-0 flex-1 truncate text-sm text-neutral-900">
                {id || "(empty)"}
              </span>
              <IconButton
                className="p-1"
                label={`Move “${id}” up`}
                disabled={index === 0}
                onClick={() => reorder.move(id, index - 1)}
              >
                <LuArrowUp className="size-4" aria-hidden />
              </IconButton>
              <IconButton
                className="p-1"
                label={`Move “${id}” down`}
                disabled={index === ids.length - 1}
                onClick={() => reorder.move(id, index + 1)}
              >
                <LuArrowDown className="size-4" aria-hidden />
              </IconButton>
            </li>
          );
        })}
      </ol>
      <p className="text-xs text-neutral-500">
        Drag a row, use its arrows, or press Alt and an arrow key.
      </p>
      <p role="status" className="sr-only">
        {reorder.announcement}
      </p>
    </div>
  );
}
