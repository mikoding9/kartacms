/** Data tab: files on their way to features other than the one shown, and those that failed (D-186). */
import { useSyncExternalStore } from "react";
import { Button } from "../ui/index.tsx";
import { type Sending, type SendQueue, sameTarget, type Target } from "./sendQueue.ts";

/** What leaving the page would lose: files under way, or waiting for a new feature to be saved. */
export function useUnsentFiles(queue: SendQueue): "sending" | "held" | null {
  // One word, so that the tab isn't drawn again for every step of the progress.
  return useSyncExternalStore(queue.subscribe, () => {
    const items = queue.items();
    if (items.some((item) => item.target && item.status !== "failed")) return "sending";
    return items.some((item) => item.status === "held") ? "held" : null;
  });
}

export function SendingElsewhere({
  queue,
  shown,
  onShow,
}: {
  queue: SendQueue;
  /** The feature whose panel or form is open, which shows its own. */
  shown: Target | null;
  /** Null while another feature's form is open. */
  onShow: ((target: Target) => void) | null;
}) {
  const all = useSyncExternalStore(queue.subscribe, queue.items);
  // An id of data that is gone may be another feature's now.
  const replaced = new Set(
    all.filter((item) => item.dataChanged === "replaced").map((item) => item.target?.data),
  );
  const items = all.filter((item) => item.target && !sameTarget(item.target, shown));
  const underWay = items.filter((item) => item.status !== "failed").length;
  const failed: { target: Target; items: Sending[] }[] = [];
  for (const item of items) {
    if (item.status !== "failed" || !item.target) continue;
    const { target } = item;
    const group = failed.find((one) => sameTarget(one.target, target));
    if (group) group.items.push(item);
    else failed.push({ target, items: [item] });
  }
  return (
    <div role="status" className="space-y-1 text-sm empty:hidden">
      {underWay > 0 && (
        <p className="rounded-md bg-neutral-50 px-3 py-2 text-neutral-700">
          Sending {underWay} {underWay === 1 ? "file" : "files"}. Keep this page open until that is
          done.
        </p>
      )}
      {failed.map(({ target, items: lost }) => (
        <div
          key={`${target.data}:${target.id}`}
          className="flex flex-wrap items-center gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-red-800"
        >
          <p className="min-w-0 flex-1 basis-48">
            {lost.length === 1 ? "1 file was" : `${lost.length} files were`} not added to feature{" "}
            {target.id}
            {replaced.has(target.data) ? ", as the layer's data was replaced" : ""}.
          </p>
          {onShow && !replaced.has(target.data) && (
            <Button className="px-2 py-1 text-xs" onClick={() => onShow(target)}>
              Show feature {target.id}
            </Button>
          )}
          <Button className="px-2 py-1 text-xs" onClick={() => queue.cancelFailed(target)}>
            Dismiss
          </Button>
        </div>
      ))}
    </div>
  );
}
