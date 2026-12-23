/**
 * Loading placeholders shaped like what is coming (D-142): pulsing bars in the
 * place of a table's rows or a grid's cards. Each is one status with a label for
 * screen readers; the bars are hidden from them. Pulsing stops for people who
 * ask their system for reduced motion.
 */

const cx = (...classes: (string | false | undefined)[]) => classes.filter(Boolean).join(" ");

/** Stable keys for `count` placeholders that never reorder: "row-0", "row-1"… */
const slots = (count: number, name: string) =>
  Array.from({ length: count }, (_, at) => ({ key: `${name}-${at}`, at }));

/** Bar widths, cycled so rows look like text of different lengths. */
const WIDTHS = ["w-3/4", "w-1/2", "w-2/3", "w-1/3", "w-5/6", "w-2/5"];

export function SkeletonBar({ className }: { className?: string | undefined }) {
  return (
    <span
      className={cx(
        "block h-3 rounded bg-neutral-200 motion-safe:animate-pulse",
        className ?? "w-full",
      )}
    />
  );
}

/** A table's frame with a header and `rows` rows of bars, `columns` wide. */
export function TableSkeleton({
  label,
  columns = 4,
  rows = 5,
  framed = true,
}: {
  label: string;
  columns?: number | undefined;
  rows?: number | undefined;
  /** Draw the table's card around it; off when it sits inside one already. */
  framed?: boolean | undefined;
}) {
  return (
    <div
      role="status"
      aria-label={label}
      className={cx(framed && "overflow-hidden rounded-lg border border-neutral-200 bg-surface")}
    >
      <div aria-hidden className="border-b border-neutral-200 bg-neutral-50 px-4 py-3">
        <div className="flex gap-6">
          {slots(columns, "head").map(({ key }) => (
            <SkeletonBar key={key} className="h-2.5 w-16 flex-none" />
          ))}
        </div>
      </div>
      <div aria-hidden className="divide-y divide-neutral-100">
        {slots(rows, "row").map(({ key: rowKey, at: row }) => (
          <div key={rowKey} className="flex items-center gap-6 px-4 py-3.5">
            {slots(columns, "cell").map(({ key, at: column }) => (
              <div key={key} className={column === 0 ? "flex-[2]" : "flex-1"}>
                <SkeletonBar className={WIDTHS[(row + column) % WIDTHS.length]} />
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

/** Cards in the maps grid's layout: a title, a line of text and two details. */
export function CardGridSkeleton({
  label,
  cards = 6,
  media = false,
}: {
  label: string;
  cards?: number | undefined;
  /** A picture at the top of each card. */
  media?: boolean | undefined;
}) {
  return (
    <div role="status" aria-label={label}>
      <div aria-hidden className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {slots(cards, "card").map(({ key, at: card }) => (
          <div
            key={key}
            className="flex flex-col gap-3 overflow-hidden rounded-lg border border-neutral-200 bg-surface p-4"
          >
            {media && <div className="-mx-4 -mt-4 mb-1 aspect-[16/10] bg-neutral-100" />}
            <SkeletonBar className={cx("h-4", WIDTHS[card % WIDTHS.length])} />
            <SkeletonBar className="w-5/6" />
            <div className="mt-1 space-y-2">
              <SkeletonBar className="w-1/3" />
              <SkeletonBar className="w-2/5" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * "Saving…" with a spinner, beside a control that saves as soon as it changes
 * (a checkbox, radio or switch), while its request runs. Announced politely.
 */
export function Saving({ show, label = "Saving…" }: { show: boolean; label?: string | undefined }) {
  return (
    <span role="status" className="inline-flex items-center gap-1.5 text-xs text-neutral-600">
      {show && (
        <>
          <svg
            aria-hidden
            viewBox="0 0 24 24"
            className="size-3.5 motion-safe:animate-spin"
            fill="none"
            stroke="currentColor"
            strokeWidth={2.5}
            strokeLinecap="round"
          >
            <path d="M21 12a9 9 0 1 1-6.219-8.56" />
          </svg>
          {label}
        </>
      )}
    </span>
  );
}
