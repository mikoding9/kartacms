/** Building blocks shared by the explore pages: the page frame, badges, thumbnails and states. */
import { Button as BaseButton } from "@base-ui/react/button";
import { Menu } from "@base-ui/react/menu";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { IconType } from "react-icons";
import {
  LuCheck,
  LuCopy,
  LuLayers,
  LuLogIn,
  LuMap,
  LuMenu,
  LuMonitor,
  LuMoon,
  LuSun,
} from "react-icons/lu";
import useSWR from "swr";
import { Link } from "wouter";
import logoUrl from "../brand/karta-logo.svg";
import logoOnDarkUrl from "../brand/karta-logo-on-dark.svg";
import { APP_NAME, PRODUCT_NAME } from "../brand/name.ts";
import { THEME_CHOICES, type ThemeChoice, useResolvedTheme, useTheme } from "../theme/theme.ts";
import { accentCss } from "./accent.ts";
import { type CatalogueLink, getJson } from "./api.ts";
import { useLook } from "./look.ts";

export const cx = (...classes: (string | false | null | undefined)[]) =>
  classes.filter(Boolean).join(" ");

export const FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-600";

const MENU_TRIGGER = cx(
  "inline-flex size-9 items-center justify-center rounded-md text-neutral-600 hover:bg-neutral-100 hover:text-neutral-900 data-popup-open:bg-neutral-100",
  FOCUS_RING,
);

/** The frame of every explore page: a top bar, the content, and a footer (D-150). */
export function PageShell({ children }: { children: ReactNode }) {
  const look = useLook();
  const accent = look?.accent;
  const links = look?.headerLinks ?? [];
  const css = useMemo(() => (accent ? accentCss(accent) : null), [accent]);
  return (
    <div className="flex min-h-full flex-col bg-surface text-neutral-900">
      {css && <style>{css}</style>}
      <a
        href="#explore-main"
        className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:bg-surface focus:px-3 focus:py-2 focus:shadow"
      >
        Skip to content
      </a>
      <header className="sticky top-0 z-30 border-b border-neutral-200 bg-surface/85 backdrop-blur">
        <div className="mx-auto flex h-16 max-w-7xl items-center justify-between gap-4 px-4 sm:px-6 lg:px-8">
          <Link href="/explore" className={cx("min-w-0 rounded-md", FOCUS_RING)}>
            <Brand />
          </Link>
          <nav aria-label="Site" className="flex shrink-0 items-center gap-1 sm:gap-2">
            {/* With links of the owner's (D-200), a phone gets them all in a menu. */}
            <Link href="/explore" className={cx(HEADER_LINK, links.length > 0 && "max-md:hidden")}>
              Explore
            </Link>
            {links.map((link) => (
              <a
                key={link.url + link.label}
                href={link.url}
                className={cx(HEADER_LINK, "max-md:hidden")}
              >
                {link.label}
              </a>
            ))}
            <ThemeMenu />
            {look?.signIn && (
              // A full page load: sign-in is the admin panel's page.
              <a
                href="/login"
                className={cx(
                  "ml-1 inline-flex items-center gap-1.5 rounded-md border border-neutral-300 px-3 py-1.5 text-sm font-medium text-neutral-800 hover:bg-neutral-100",
                  FOCUS_RING,
                )}
              >
                <LuLogIn aria-hidden className="size-4" />
                Sign in
              </a>
            )}
            {links.length > 0 && <LinksMenu links={links} />}
          </nav>
        </div>
      </header>
      <main id="explore-main" className="flex-1">
        {children}
      </main>
      <Footer />
    </div>
  );
}

/** The owner's logo, or their name, or Karta's logo (D-199). */
function Brand() {
  const look = useLook();
  // Not known yet: nothing, rather than a logo that is replaced.
  if (!look) return <span className="block h-7" />;
  if (!look.logoUrl && look.name) {
    return (
      <span className="block truncate font-heading text-lg font-semibold text-neutral-900">
        {look.name}
      </span>
    );
  }
  const own = look.logoUrl !== null;
  const alt = own ? (look.name ?? "Explore") : `${APP_NAME}: explore`;
  const size = own ? "h-9 w-auto max-w-44 object-contain object-left sm:max-w-64" : "h-7 w-auto";
  return (
    <>
      <img src={look.logoUrl ?? logoUrl} alt={alt} className={cx(size, "dark:hidden")} />
      <img
        src={look.logoDarkUrl ?? look.logoUrl ?? logoOnDarkUrl}
        alt={alt}
        className={cx(size, "hidden dark:block")}
      />
    </>
  );
}

const HEADER_LINK = cx(
  "max-w-48 truncate rounded-md px-2 py-1.5 text-sm font-medium text-neutral-600 hover:text-neutral-900",
  FOCUS_RING,
);

/** The header's links, where the screen is too narrow to show them. */
function LinksMenu({ links }: { links: CatalogueLink[] }) {
  const item =
    "block cursor-pointer truncate px-3 py-2 text-sm outline-none select-none data-highlighted:bg-neutral-100";
  return (
    <Menu.Root>
      <Menu.Trigger aria-label="More links" className={cx(MENU_TRIGGER, "md:hidden")}>
        <LuMenu aria-hidden className="size-4.5" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner sideOffset={6} align="end" className="z-50 outline-none">
          <Menu.Popup className="max-w-72 min-w-40 rounded-md border border-neutral-200 bg-surface py-1 text-neutral-900 shadow-lg outline-none">
            <Menu.LinkItem render={<Link href="/explore" />} closeOnClick className={item}>
              Explore
            </Menu.LinkItem>
            {links.map((link) => (
              <Menu.LinkItem key={link.url + link.label} href={link.url} className={item}>
                {link.label}
              </Menu.LinkItem>
            ))}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

const THEME_ICONS: Record<ThemeChoice, IconType> = {
  system: LuMonitor,
  light: LuSun,
  dark: LuMoon,
};

/** System, Light or Dark: the same choice as the admin panel's (D-115), kept per browser. */
export function ThemeMenu() {
  const choice = useTheme((state) => state.choice);
  const setChoice = useTheme((state) => state.setChoice);
  const resolved = useResolvedTheme();
  const Shown = resolved === "dark" ? LuMoon : LuSun;
  return (
    <Menu.Root>
      <Menu.Trigger aria-label="Theme" className={MENU_TRIGGER}>
        <Shown aria-hidden className="size-4.5" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner sideOffset={6} align="end" className="z-50 outline-none">
          <Menu.Popup className="min-w-36 rounded-md border border-neutral-200 bg-surface py-1 text-neutral-900 shadow-lg outline-none">
            <Menu.RadioGroup
              value={choice}
              onValueChange={(value) => setChoice(value as ThemeChoice)}
            >
              {THEME_CHOICES.map(({ value, label }) => {
                const Icon = THEME_ICONS[value];
                return (
                  <Menu.RadioItem
                    key={value}
                    value={value}
                    closeOnClick
                    className="flex cursor-pointer items-center gap-2 px-3 py-1.5 text-sm outline-none select-none data-highlighted:bg-neutral-100"
                  >
                    <Icon aria-hidden className="size-4 text-neutral-500" />
                    <span className="flex-1">{label}</span>
                    <Menu.RadioItemIndicator>
                      <LuCheck aria-hidden className="size-4 text-primary-600" />
                    </Menu.RadioItemIndicator>
                  </Menu.RadioItem>
                );
              })}
            </Menu.RadioGroup>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

const FOOTER_LINK = cx(
  "rounded-sm text-neutral-600 hover:text-neutral-900 hover:underline",
  FOCUS_RING,
);

function Footer() {
  const links = useLook()?.footerLinks ?? [];
  // The version, when the server says it; the footer stands without it.
  const { data: health } = useSWR<{ version?: string }>("/api/health", getJson, {
    shouldRetryOnError: false,
  });
  return (
    <footer className="border-t border-neutral-200 bg-neutral-50">
      {links.length > 0 && (
        <nav
          aria-label="Links"
          className="mx-auto flex max-w-7xl flex-wrap gap-x-6 gap-y-2 px-4 pt-6 text-sm sm:px-6 lg:px-8"
        >
          {links.map((link) => (
            <a
              key={link.url + link.label}
              href={link.url}
              className={cx(FOOTER_LINK, "max-w-full truncate")}
            >
              {link.label}
            </a>
          ))}
        </nav>
      )}
      <div className="mx-auto flex max-w-7xl flex-col gap-3 px-4 py-6 text-xs text-neutral-500 sm:flex-row sm:items-center sm:justify-between sm:px-6 lg:px-8">
        <p>
          Published with {PRODUCT_NAME}
          {health?.version && <span> {health.version}</span>}.
        </p>
        <nav aria-label="For developers" className="flex flex-wrap gap-x-5 gap-y-2">
          <a href="/ogc" className={FOOTER_LINK}>
            OGC API
          </a>
          <a href="/pub/openapi.json" className={FOOTER_LINK}>
            Public API (OpenAPI)
          </a>
        </nav>
      </div>
    </footer>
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
        "inline-flex items-center rounded px-2 py-0.5 text-xs font-medium",
        tone === "blue" && "bg-primary-50 text-primary-800 ring-1 ring-primary-200 ring-inset",
        tone === "orange" && "bg-amber-50 text-amber-800 ring-1 ring-amber-200 ring-inset",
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
          className="absolute inset-0 h-full w-full object-cover transition-transform duration-500 motion-safe:group-hover:scale-105"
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
  "inline-flex items-center justify-center gap-1.5 rounded-md border border-neutral-300 bg-surface px-3.5 py-2 text-sm font-medium text-neutral-800 shadow-xs hover:bg-neutral-100",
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
        "inline-flex shrink-0 items-center gap-1.5 rounded-md border border-neutral-300 bg-surface px-2.5 py-1.5 text-xs font-medium text-neutral-700 hover:bg-neutral-100",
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
