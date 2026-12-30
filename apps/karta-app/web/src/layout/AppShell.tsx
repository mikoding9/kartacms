import { Button as BaseButton } from "@base-ui/react/button";
import { Dialog } from "@base-ui/react/dialog";
import { Tooltip as BaseTooltip } from "@base-ui/react/tooltip";
import type { ReactNode } from "react";
import { Suspense, useEffect, useId, useState } from "react";
import type { IconType } from "react-icons";
import {
  LuArrowUpRight,
  LuBookOpen,
  LuCompass,
  LuFolder,
  LuGlobe,
  LuHistory,
  LuKeyRound,
  LuLayers,
  LuListChecks,
  LuLogOut,
  LuMap,
  LuMenu,
  LuPanelLeftClose,
  LuPanelLeftOpen,
  LuShapes,
  LuType,
  LuUserRound,
  LuUsers,
  LuWebhook,
  LuWrench,
  LuX,
} from "react-icons/lu";
import { Link, useLocation } from "wouter";
import type { Ability } from "../api/types.ts";
import { can } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { useSession } from "../auth/session.ts";
import { Logo, LogoMark } from "../brand/Logo.tsx";
import { APP_NAME } from "../brand/name.ts";
import { useMapsHref } from "../maps/lastMap.ts";
import { NotificationBell } from "../notifications/NotificationBell.tsx";
import { CommandPalette, PaletteTrigger } from "../palette/CommandPalette.tsx";
import { SampleDialogs } from "../sample/SampleDialogs.tsx";
import { ThemeSpinner } from "../theme/ThemeSpinner.tsx";
import { Spinner, Tooltip } from "../ui/index.tsx";
import { Toaster } from "../ui/toast.tsx";
import { askToLeave } from "../ui/useUnsavedChangesGuard.tsx";
import { Decoration } from "./Decoration.tsx";
import { PageError } from "./PageError.tsx";
import { isTyping, toggleShortcutLabel, useSidebar } from "./sidebarState.ts";
import { VersionLabel } from "./VersionLabel.tsx";

interface NavItem {
  label: string;
  href: string;
  icon: IconType;
  isActive: (path: string) => boolean;
  needs?: Ability;
  /** Opens a page outside the signed-in shell (the API reference). */
  leavesShell?: boolean;
}

interface NavSection {
  /** A heading for the group, e.g. "Assets"; none for the top items. */
  label?: string;
  items: NavItem[];
  needs?: Ability;
  /** Pushed to the bottom of the sidebar. */
  atBottom?: boolean;
}

const under = (prefix: string) => (path: string) =>
  path === prefix || path.startsWith(`${prefix}/`);

/**
 * Sidebar items in the order of docs/architecture/07-admin-panel.md (D-141, D-145); only
 * screens that exist. The logo is the way to the dashboard (no nav item). Non-admins get Maps, Layers, Files, Access › API keys,
 * Settings › Account and the API reference (D-085, D-100). A section with no item
 * left for the user is not shown.
 */
const NAV: NavSection[] = [
  {
    items: [
      { label: "Maps", href: "/maps", icon: LuMap, isActive: under("/maps") },
      { label: "Layers", href: "/layers", icon: LuLayers, isActive: under("/layers") },
      // /files opens Uploads for those who have them, Exports for everyone else.
      { label: "Files", href: "/files", icon: LuFolder, isActive: under("/files") },
      {
        label: "Jobs",
        href: "/jobs",
        icon: LuListChecks,
        isActive: under("/jobs"),
        needs: "manage_layers",
      },
    ],
  },
  {
    label: "Assets",
    needs: "administer",
    items: [
      {
        label: "Basemaps",
        href: "/assets/basemaps",
        icon: LuGlobe,
        isActive: under("/assets/basemaps"),
      },
      { label: "Icons", href: "/assets/icons", icon: LuShapes, isActive: under("/assets/icons") },
      { label: "Fonts", href: "/assets/fonts", icon: LuType, isActive: under("/assets/fonts") },
    ],
  },
  {
    label: "Access",
    items: [
      {
        label: "People",
        href: "/access/users",
        icon: LuUsers,
        isActive: (path) => under("/access/users")(path) || under("/access/teams")(path),
        needs: "administer",
      },
      {
        label: "Audit log",
        href: "/access/audit",
        icon: LuHistory,
        isActive: under("/access/audit"),
        needs: "administer",
      },
      {
        label: "API keys",
        href: "/access/api-keys",
        icon: LuKeyRound,
        isActive: under("/access/api-keys"),
      },
    ],
  },
  {
    label: "Settings",
    items: [
      {
        label: "Catalogue",
        href: "/settings/catalogue",
        icon: LuCompass,
        isActive: under("/settings/catalogue"),
        needs: "administer",
      },
      {
        label: "Webhooks",
        href: "/settings/webhooks",
        icon: LuWebhook,
        isActive: under("/settings/webhooks"),
        needs: "administer",
      },
      {
        label: "Tools",
        href: "/settings/tools",
        icon: LuWrench,
        isActive: under("/settings/tools"),
        needs: "administer",
      },
      { label: "Account", href: "/account", icon: LuUserRound, isActive: under("/account") },
    ],
  },
  {
    // Public, outside the shell (D-108); it opens in the same tab and links back.
    // Kept at the bottom, just above Sign out.
    atBottom: true,
    items: [
      {
        label: "API reference",
        href: "/docs/api",
        icon: LuBookOpen,
        isActive: under("/docs/api"),
        leavesShell: true,
      },
    ],
  },
];

/** The dashboard and the pages that the sidebar opens: not a single map, layer or job. */
const isFirstLevel = (path: string) =>
  path === "/" || NAV.some((section) => section.items.some((item) => item.href === path));

/** Screens that fill the content area edge to edge (the map editor), without padding or scrolling. */
const isFullBleed = (path: string) => /^\/maps\/[^/]+$/.test(path);

const cx = (...classes: (string | false | null | undefined)[]) => classes.filter(Boolean).join(" ");

/**
 * The signed-in frame: the sidebar and the scrolling content area. From md up the
 * sidebar collapses to icons (remembered, Ctrl/Cmd+B); below md it is a drawer
 * opened from a top bar.
 */
export function AppShell({ children }: { children: ReactNode }) {
  const [location] = useLocation();
  const fullBleed = isFullBleed(location);
  const collapsed = useSidebar((state) => (fullBleed ? state.editorCollapsed : state.collapsed));
  const toggle = useSidebar((state) => state.toggle);
  const [drawerOpen, setDrawerOpen] = useState(false);

  // A link followed in the drawer closes it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the location changes
  useEffect(() => setDrawerOpen(false), [location]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== "b" || !(event.metaKey || event.ctrlKey)) return;
      if (event.altKey || event.shiftKey || isTyping(event.target)) return;
      event.preventDefault();
      toggle(fullBleed);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggle, fullBleed]);

  // The frame stays while a page's files load, and when they can't be.
  const page = (
    <PageError>
      <Suspense
        fallback={
          <div className="flex flex-1 items-center justify-center py-16">
            <Spinner label="Loading" />
          </div>
        }
      >
        {children}
      </Suspense>
    </PageError>
  );

  return (
    <BaseTooltip.Provider delay={300}>
      <div className="flex min-h-screen flex-col bg-neutral-50 text-sm text-neutral-900 md:h-screen md:flex-row">
        <header className="flex shrink-0 items-center gap-2 border-b border-neutral-200 bg-neutral-100 px-3 py-2 md:hidden">
          <IconButton label="Open menu" onClick={() => setDrawerOpen(true)}>
            <LuMenu className="size-5" aria-hidden />
          </IconButton>
          <HomeLink side="bottom">
            <Logo className="h-7 w-auto" />
          </HomeLink>
          <div className="ml-auto flex items-center gap-1">
            <PaletteTrigger collapsed />
            <NotificationBell collapsed />
            {!fullBleed && <ThemeSpinner shape="bar" />}
          </div>
        </header>
        <Dialog.Root open={drawerOpen} onOpenChange={setDrawerOpen}>
          <Dialog.Portal>
            <Dialog.Backdrop className="fixed inset-0 bg-black/30 md:hidden" />
            <Dialog.Popup
              aria-label="Menu"
              className="fixed inset-y-0 left-0 flex w-64 max-w-[85vw] flex-col bg-neutral-100 text-sm text-neutral-900 shadow-xl md:hidden"
            >
              <SidebarContent collapsed={false} onClose={() => setDrawerOpen(false)} />
            </Dialog.Popup>
          </Dialog.Portal>
        </Dialog.Root>
        <aside
          className={cx(
            "hidden shrink-0 flex-col border-r border-neutral-200 bg-neutral-100 transition-[width] duration-150 md:flex",
            collapsed ? "w-16" : "w-56",
          )}
        >
          <SidebarContent collapsed={collapsed} onToggle={() => toggle(fullBleed)} />
        </aside>
        {/* relative: absolutely positioned content (sr-only labels, overlays) stays
            inside this scroll area instead of stretching the whole page. */}
        {fullBleed ? (
          <main className="relative flex min-h-0 min-w-0 flex-1 flex-col md:overflow-hidden">
            {page}
          </main>
        ) : (
          <div className="relative flex min-w-0 flex-1">
            <Decoration />
            {/* Below md the window scrolls and this never does, so a header that should stay in
                view (`data-sticks`) needs it not to be a scroll area there. */}
            <main className="relative min-w-0 flex-1 overflow-y-auto max-md:has-[[data-sticks]]:overflow-visible">
              {/* Scrolls away with the page. Narrow screens have it in the top bar. */}
              <ThemeSpinner shape="corner" className="max-md:hidden" />
              <div className="p-6 md:p-8">{page}</div>
            </main>
            {isFirstLevel(location) && (
              // Over the decoration, so with a ground of its own. Narrow screens have it in the menu.
              <VersionLabel
                link
                className="absolute right-3 bottom-3 z-10 rounded-full border border-neutral-200 bg-surface/90 px-2.5 py-0.5 text-xs text-neutral-500 hover:text-neutral-900 focus-visible:outline-2 focus-visible:outline-primary-600 max-md:hidden"
              />
            )}
          </div>
        )}
        <CommandPalette />
        <SampleDialogs />
        <Toaster />
      </div>
    </BaseTooltip.Provider>
  );
}

/** The logo, the sections and Sign out; icons only when collapsed. */
function SidebarContent({
  collapsed,
  onToggle,
  onClose,
}: {
  collapsed: boolean;
  /** The desktop sidebar's collapse button. */
  onToggle?: () => void;
  /** The drawer's close button. */
  onClose?: () => void;
}) {
  const [location] = useLocation();
  const user = useCurrentUser();
  const mapsHref = useMapsHref(user.id, location);
  const { signOut } = useSession();
  const [signingOut, setSigningOut] = useState(false);
  const [signOutFailed, setSignOutFailed] = useState(false);
  const idPrefix = useId();

  const handleSignOut = async () => {
    setSigningOut(true);
    setSignOutFailed(false);
    try {
      await signOut();
    } catch {
      setSignOutFailed(true);
      setSigningOut(false);
    }
  };

  const sections = NAV.filter((section) => !section.needs || can(user, section.needs))
    .map((section) => ({
      ...section,
      items: section.items.filter((item) => !item.needs || can(user, item.needs)),
    }))
    .filter((section) => section.items.length > 0);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        className={cx(
          "flex shrink-0 gap-1 px-3 pt-4 pb-3",
          collapsed ? "flex-col items-center" : "items-center justify-between",
        )}
      >
        <HomeLink side="right" className="px-1">
          {collapsed ? <LogoMark label="" className="size-8" /> : <Logo className="h-8 w-auto" />}
        </HomeLink>
        {onToggle && <NotificationBell collapsed={collapsed} />}
        {onToggle && (
          <IconButton
            label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            hint={toggleShortcutLabel()}
            keyShortcuts="Meta+B Control+B"
            onClick={onToggle}
          >
            {collapsed ? (
              <LuPanelLeftOpen className="size-4" aria-hidden />
            ) : (
              <LuPanelLeftClose className="size-4" aria-hidden />
            )}
          </IconButton>
        )}
        {onClose && (
          <IconButton label="Close menu" onClick={onClose}>
            <LuX className="size-5" aria-hidden />
          </IconButton>
        )}
      </div>
      {onToggle && (
        <div className="shrink-0 px-3 pb-2">
          <PaletteTrigger collapsed={collapsed} />
        </div>
      )}
      <nav aria-label="Main" className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 pb-2">
        <ul className="flex flex-1 flex-col">
          {sections.map((section, index) => {
            const headingId = section.label ? `${idPrefix}-${section.label}` : undefined;
            return (
              <li
                key={section.label ?? `section-${index}`}
                className={cx(
                  section.atBottom ? "mt-auto pt-4" : index > 0 && "pt-4",
                  collapsed && index > 0 && !section.atBottom && "mt-4 border-t border-neutral-200",
                )}
              >
                {section.label && (
                  <p
                    id={headingId}
                    className={
                      collapsed
                        ? "sr-only"
                        : "px-3 pb-1 text-xs font-medium tracking-wide text-neutral-500 uppercase"
                    }
                  >
                    {section.label}
                  </p>
                )}
                <ul className="flex flex-col gap-1" aria-labelledby={headingId}>
                  {section.items.map((item) => (
                    <NavLink
                      key={item.href}
                      item={item}
                      href={item.href === "/maps" ? mapsHref : item.href}
                      active={item.isActive(location)}
                      collapsed={collapsed}
                    />
                  ))}
                </ul>
              </li>
            );
          })}
        </ul>
      </nav>
      <div className="shrink-0 border-t border-neutral-200 p-3">
        {signOutFailed && (
          <p role="alert" className="mb-2 text-xs text-red-600">
            Signing out failed. Try again.
          </p>
        )}
        <Tooltip label="Sign out" side="right" disabled={!collapsed}>
          <BaseButton
            type="button"
            disabled={signingOut}
            aria-busy={signingOut || undefined}
            aria-label={collapsed ? "Sign out" : undefined}
            onClick={() => askToLeave(() => void handleSignOut())}
            className={cx(
              "flex w-full items-center gap-2 rounded-md py-1.5 font-medium text-neutral-700",
              collapsed ? "justify-center px-0" : "px-3",
              "hover:bg-neutral-200 hover:text-neutral-900 focus-visible:outline-2 focus-visible:outline-primary-600",
              "disabled:cursor-wait disabled:text-neutral-500 disabled:hover:bg-transparent",
            )}
          >
            {signingOut ? (
              <Spinner className="size-4 shrink-0" />
            ) : (
              <LuLogOut className="size-4 shrink-0" aria-hidden />
            )}
            {!collapsed && (signingOut ? "Signing out…" : "Sign out")}
          </BaseButton>
        </Tooltip>
        {onClose && <VersionLabel className="mt-2 px-3 text-xs text-neutral-500" />}
      </div>
    </div>
  );
}

function NavLink({
  item,
  href,
  active,
  collapsed,
}: {
  item: NavItem;
  /** Where it leads now: Maps goes back to the map worked on. */
  href: string;
  active: boolean;
  collapsed: boolean;
}) {
  const Icon = item.icon;
  return (
    <li>
      <Tooltip label={item.label} side="right" disabled={!collapsed}>
        <Link
          href={href}
          data-tour={`nav-${item.href}`}
          aria-current={active ? "page" : undefined}
          className={cx(
            "relative flex items-center gap-2 rounded-md py-1.5 font-medium",
            collapsed ? "justify-center px-0" : "px-3",
            "focus-visible:outline-2 focus-visible:outline-primary-600",
            active
              ? "bg-surface text-link-strong shadow-sm before:absolute before:inset-y-1.5 before:left-0 before:w-[3px] before:rounded-full before:bg-nav-active"
              : "text-neutral-700 hover:bg-neutral-200 hover:text-neutral-900",
          )}
        >
          <Icon className="size-4 shrink-0" aria-hidden />
          <span className={collapsed ? "sr-only" : "truncate"}>{item.label}</span>
          {item.leavesShell && !collapsed && (
            <LuArrowUpRight className="ml-auto size-3.5 shrink-0 text-neutral-400" aria-hidden />
          )}
        </Link>
      </Tooltip>
    </li>
  );
}

/** A small square button with an accessible name and a tooltip. */
function IconButton({
  label,
  hint,
  keyShortcuts,
  onClick,
  children,
}: {
  label: string;
  /** Shown after the label in the tooltip, e.g. a shortcut. */
  hint?: string;
  keyShortcuts?: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip label={hint ? `${label} (${hint})` : label} side="right">
      <BaseButton
        type="button"
        aria-label={label}
        aria-keyshortcuts={keyShortcuts}
        onClick={onClick}
        className="inline-flex size-8 items-center justify-center rounded-md text-neutral-600 hover:bg-neutral-200 hover:text-neutral-900 focus-visible:outline-2 focus-visible:outline-primary-600"
      >
        {children}
      </BaseButton>
    </Tooltip>
  );
}

/**
 * The logo, which is the way to the dashboard: there is no Dashboard nav item
 * (D-146). Named "Dashboard", with a tooltip, and the current page on `/`.
 */
function HomeLink({
  side,
  className,
  children,
}: {
  side: "right" | "bottom";
  className?: string;
  children: ReactNode;
}) {
  const [location] = useLocation();
  return (
    <Tooltip label={`Dashboard (${APP_NAME} home)`} side={side}>
      <Link
        href="/"
        aria-label="Dashboard"
        aria-current={location === "/" ? "page" : undefined}
        data-tour="home"
        className={cx(
          "rounded-md focus-visible:outline-2 focus-visible:outline-primary-600",
          className,
        )}
      >
        {children}
      </Link>
    </Tooltip>
  );
}
