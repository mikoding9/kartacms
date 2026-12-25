import type { ReactNode } from "react";
import { Link } from "wouter";
import { SkeletonBar } from "../ui/skeleton.tsx";

/** A dashboard card: a heading, an optional "View all" link, and a body (D-145). */
export function Card({
  title,
  href,
  linkLabel = "View all",
  children,
  className,
  tour,
  action,
}: {
  title: string;
  href?: string | undefined;
  linkLabel?: string;
  children: ReactNode;
  className?: string | undefined;
  /** The `data-tour` value, for the guided tour. */
  tour?: string | undefined;
  /** A control in the heading row, e.g. Dismiss. */
  action?: ReactNode;
}) {
  const headingId = `card-${title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
  return (
    <section
      aria-labelledby={headingId}
      data-tour={tour}
      className={`flex min-w-0 flex-col rounded-lg border border-neutral-200 bg-surface p-4 shadow-sm ${className ?? ""}`}
    >
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 id={headingId} className="text-sm font-semibold text-neutral-900">
          {title}
        </h2>
        {href && (
          <Link href={href} className="text-xs font-medium text-link hover:underline">
            {linkLabel}
            <span className="sr-only">: {title}</span>
          </Link>
        )}
        {action}
      </div>
      {children}
    </section>
  );
}

/** A card body still loading: a few bars. */
export function CardRowsSkeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div aria-hidden className="flex flex-col gap-3">
      {Array.from({ length: rows }, (_, i) => `row-${i}`).map((key) => (
        <SkeletonBar key={key} className="h-4 w-full" />
      ))}
    </div>
  );
}

/** One line of a card's list: a main part and a quiet right-hand part. */
export function CardRow({ children, aside }: { children: ReactNode; aside?: ReactNode }) {
  return (
    <li className="flex items-center justify-between gap-3 py-2 text-sm first:pt-0 last:pb-0">
      <div className="min-w-0 flex-1">{children}</div>
      {aside && <div className="shrink-0 text-xs text-neutral-600">{aside}</div>}
    </li>
  );
}

/** What a card says when it has nothing to list. */
export function CardEmpty({ children }: { children: ReactNode }) {
  return <p className="text-sm text-neutral-600">{children}</p>;
}

/** A card whose request failed. */
export function CardError() {
  return <p className="text-sm text-red-700">Could not load this. Reload the page to try again.</p>;
}
