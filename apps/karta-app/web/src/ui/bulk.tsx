/**
 * Bulk actions on a table's ticked rows (D-145). There are no bulk endpoints:
 * each row is one call to the single-item endpoint, a few at a time, and one
 * toast sums them up.
 */
import { type ReactNode, useState } from "react";
import { ApiError } from "../api/client.ts";
import { Button, ConfirmDialog } from "./index.tsx";
import { toast } from "./toast.tsx";

/** How many requests run at once. */
export const BULK_CONCURRENCY = 4;

export interface BulkWords {
  /** The verb as the toast starts, e.g. "Deleted". */
  past: string;
  /** The verb after "Could not", e.g. "delete". */
  verb: string;
  /** The thing, singular and plural, e.g. ["upload", "uploads"]. */
  noun: readonly [string, string];
}

export interface BulkFailure<T> {
  item: T;
  error: unknown;
}

export interface BulkResult {
  done: number;
  failed: number;
}

const plural = (count: number, noun: readonly [string, string]) =>
  `${count} ${count === 1 ? noun[0] : noun[1]}`;

const messageOf = (error: unknown) =>
  error instanceof ApiError || error instanceof Error
    ? error.message
    : "Something went wrong. Try again.";

/**
 * Runs `fn` for each item, `BULK_CONCURRENCY` at a time, then shows one toast:
 * "Deleted 5 uploads", "Deleted 3 of 5 uploads; 2 failed." with the first
 * error, or an error when none worked. `after` runs at the end, e.g. to revalidate.
 * `explain` words the failures itself, e.g. with links, instead of the first error.
 * `remark` adds what else the person should know when all worked, e.g. what was kept.
 */
export async function runBulk<T>(
  items: readonly T[],
  fn: (item: T) => Promise<unknown>,
  words: BulkWords,
  after?: (() => unknown) | undefined,
  explain?: ((failures: BulkFailure<T>[]) => ReactNode) | undefined,
  remark?: (() => ReactNode) | undefined,
): Promise<BulkResult> {
  let done = 0;
  const failures: BulkFailure<T>[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++] as T;
      try {
        await fn(item);
        done++;
      } catch (error) {
        failures.push({ item, error });
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(BULK_CONCURRENCY, items.length) }, () => worker()),
  );
  const failed = failures.length;
  const reason = () => (explain ? explain(failures) : messageOf(failures[0]?.error));
  const total = items.length;
  const said = failed === 0 ? remark?.() : null;
  if (said) {
    toast.warning(said, `${words.past} ${plural(done, words.noun)}`);
  } else if (failed === 0) {
    toast.success(`${words.past} ${plural(done, words.noun)}.`);
  } else if (done === 0) {
    toast.error(reason(), `Could not ${words.verb} ${plural(total, words.noun)}`);
  } else {
    toast.warning(
      reason(),
      `${words.past} ${done} of ${plural(total, words.noun)}; ${failed} failed`,
    );
  }
  await after?.();
  return { done, failed };
}

/**
 * A bulk bar button. With `confirm`, it asks first in an alert dialog; then it
 * runs, shows progress, and calls `onDone` (usually the table's `clear`).
 */
export function BulkAction({
  label,
  tone = "secondary",
  confirm,
  run,
  onDone,
  disabled,
}: {
  label: string;
  tone?: "secondary" | "danger" | undefined;
  confirm?:
    | {
        title: string;
        body?: ReactNode | undefined;
        confirmLabel: string;
        /** Off until the body can say what the action does. */
        disabled?: boolean | undefined;
        /** Start on Cancel, also when the body has a control of its own. */
        focusCancel?: boolean | undefined;
      }
    | undefined;
  run: () => Promise<unknown>;
  onDone?: (() => void) | undefined;
  disabled?: boolean | undefined;
}) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    try {
      await run();
    } finally {
      setBusy(false);
      setAsking(false);
      onDone?.();
    }
  };
  return (
    <>
      <Button
        variant={tone}
        busy={busy && !confirm}
        disabled={disabled}
        onClick={() => (confirm ? setAsking(true) : void go())}
      >
        {label}
      </Button>
      {confirm && (
        <ConfirmDialog
          open={asking}
          onOpenChange={(open) => !busy && setAsking(open)}
          title={confirm.title}
          confirmLabel={confirm.confirmLabel}
          tone={tone === "danger" ? "danger" : "primary"}
          busy={busy}
          confirmDisabled={confirm.disabled ?? false}
          focusCancel={confirm.focusCancel}
          onConfirm={() => void go()}
        >
          {confirm.body}
        </ConfirmDialog>
      )}
    </>
  );
}
