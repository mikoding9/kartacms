/** Building blocks shared by the explore pages: the page frame, badges, thumbnails and states. */
import { Button as BaseButton } from "@base-ui/react/button";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { LuCheck, LuCopy, LuLayers, LuMap } from "react-icons/lu";
import { Link } from "wouter";
import logoUrl from "../brand/karta-logo.svg";
import { APP_NAME, PRODUCT_NAME } from "../brand/name.ts";

export const cx = (...classes: (string | false | null | undefined)[]) =>
  classes.filter(Boolean).join(" ");

export const FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-600";

/** The frame of every explore page: a top bar, the content, and a footer. */
export function PageShell({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-full flex-col bg-white text-neutral-900">
      <a
        href="#explore-main"
        className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:bg-white focus:px-3 focus:py-2 focus:shadow"
      >
        Skip to content
      </a>
      <header className="border-b border-neutral-200 bg-white/90 backdrop-blur">
        <div className="mx-auto flex h-16 max-w-7xl items-center justify-between px-4 sm:px-6 lg:px-8">
          <Link href="/explore" className={cx("rounded-md", FOCUS_RING)}>
            <img src={logoUrl} alt={`${APP_NAME}: explore`} className="h-7 w-auto" />
          </Link>
          <Link
            href="/explore"
            className={cx(
              "rounded-md text-sm font-medium text-neutral-600 hover:text-neutral-900",
              FOCUS_RING,
            )}
          >
            Explore
          </Link>
        </div>
      </header>
      <main id="explore-main" className="flex-1">
        {children}
      </main>
      <footer className="border-t border-neutral-200 bg-neutral-50">
        <div className="mx-auto max-w-7xl px-4 py-6 text-xs text-neutral-500 sm:px-6 lg:px-8">
          Published with {PRODUCT_NAME}.
        </div>
      </footer>
    </div>
  );
}

/** A small pill: the item's type and similar facts. */
export function Badge({
  children,
  tone = "gray",
}: {
  children: ReactNode;
  tone?: "blue" | "gray" | "orange";
}) {
  return (
    <span
      className={cx(
        "inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium",
        tone === "blue" && "bg-primary-50 text-primary-800 ring-1 ring-primary-200 ring-inset",
        tone === "orange" && "bg-orange-50 text-orange-800 ring-1 ring-orange-200 ring-inset",
        tone === "gray" && "bg-neutral-100 text-neutral-700 ring-1 ring-neutral-200 ring-inset",
      )}
    >
      {children}
    </span>
  );
}

/** A thumbnail, or a drawn placeholder when there is none or it fails to load. */
export function Thumbnail({
  url,
  type,
  className,
}: {
  url: string | null;
  type: "map" | "layer";
  className?: string;
}) {
  const [failed, setFailed] = useState(false);
  const Icon = type === "map" ? LuMap : LuLayers;
  return (
    <div className={cx("relative overflow-hidden bg-neutral-100", className)}>
      {url && !failed ? (
        <img
          src={url}
          alt=""
          loading="lazy"
          decoding="async"
          onError={() => setFailed(true)}
          className="absolute inset-0 h-full w-full object-cover"
        />
      ) : (
        <div
          data-testid="thumbnail-placeholder"
          className="absolute inset-0 flex items-center justify-center bg-linear-to-br from-primary-50 via-neutral-50 to-neutral-100"
        >
          <div
            aria-hidden
            className="absolute inset-0 opacity-60 [background-image:linear-gradient(var(--color-neutral-200)_1px,transparent_1px),linear-gradient(90deg,var(--color-neutral-200)_1px,transparent_1px)] [background-size:24px_24px]"
          />
          <Icon aria-hidden className="relative size-10 text-primary-300" />
        </div>
      )}
    </div>
  );
}

/** A centred message for empty, failed and unavailable states. */
export function StateMessage({
  icon,
  title,
  children,
  action,
  headingLevel = 2,
}: {
  icon?: ReactNode;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
  headingLevel?: 1 | 2;
}) {
  const Heading = headingLevel === 1 ? "h1" : "h2";
  return (
    <div className="mx-auto flex max-w-md flex-col items-center px-4 py-16 text-center">
      {icon && (
        <div className="mb-4 flex size-12 items-center justify-center rounded-full bg-primary-50 text-primary-600">
          {icon}
        </div>
      )}
      <Heading className="text-lg font-semibold text-neutral-900">{title}</Heading>
      {children && <div className="mt-2 text-sm text-neutral-600">{children}</div>}
      {action && <div className="mt-6">{action}</div>}
    </div>
  );
}

/** The page shown for every explore URL while the catalogue is switched off. */
export function CatalogueOff() {
  useEffect(() => {
    document.title = "Not available";
  }, []);
  return (
    <PageShell>
      <StateMessage
        headingLevel={1}
        icon={<LuMap aria-hidden className="size-6" />}
        title="This catalogue is not available."
      >
        Maps shared with you by link still open as before.
      </StateMessage>
    </PageShell>
  );
}

export const BUTTON_SECONDARY = cx(
  "inline-flex items-center justify-center gap-1.5 rounded-md border border-neutral-300 bg-white px-3.5 py-2 text-sm font-medium text-neutral-800 shadow-xs hover:bg-neutral-50",
  FOCUS_RING,
);

export const BUTTON_PRIMARY = cx(
  "inline-flex items-center justify-center gap-1.5 rounded-md bg-primary-600 px-3.5 py-2 text-sm font-medium text-on-primary shadow-xs hover:bg-primary-700",
  FOCUS_RING,
);

/** Copies `text` to the clipboard; shows "Copied" for a moment. */
export function CopyButton({ text, label }: { text: string; label: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch {
      setState("failed");
    }
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setState("idle"), 2000);
  };

  return (
    <BaseButton
      type="button"
      onClick={copy}
      aria-label={`Copy ${label}`}
      className={cx(
        "inline-flex shrink-0 items-center gap-1.5 rounded-md border border-neutral-300 bg-white px-2.5 py-1.5 text-xs font-medium text-neutral-700 hover:bg-neutral-50",
        FOCUS_RING,
      )}
    >
      {state === "copied" ? (
        <LuCheck aria-hidden className="size-3.5 text-green-600" />
      ) : (
        <LuCopy aria-hidden className="size-3.5" />
      )}
      <span aria-live="polite">
        {state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : "Copy"}
      </span>
    </BaseButton>
  );
}
