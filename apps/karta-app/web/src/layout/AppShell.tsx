import { Dialog } from "@base-ui/react/dialog";
import { Tooltip } from "@base-ui/react/tooltip";
import type { ReactElement, ReactNode } from "react";
import { useEffect, useId, useState } from "react";
import type { IconType } from "react-icons";
import {
  LuArrowUpRight,
  LuBookOpen,
  LuCompass,
  LuDownload,
  LuFileUp,
  LuGlobe,
  LuKeyRound,
  LuLayers,
  LuListChecks,
  LuLogOut,
  LuMap,
  LuMenu,
  LuPanelLeftClose,
  LuPanelLeftOpen,
  LuShapes,
  LuShieldCheck,
  LuType,
  LuUserRound,
  LuUsers,
  LuX,
} from "react-icons/lu";
import { Link, useLocation } from "wouter";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { useSession } from "../auth/session.ts";
import { Logo, LogoMark } from "../brand/Logo.tsx";
import { APP_NAME } from "../brand/name.ts";
import { THEME_ICONS, themeLabel } from "../theme/ThemeControls.tsx";
import { useTheme } from "../theme/theme.ts";
import { Spinner } from "../ui/index.tsx";
import { Toaster } from "../ui/toast.tsx";
import { isTyping, toggleShortcutLabel, useSidebar } from "./sidebarState.ts";

interface NavItem {
  label: string;
  href: string;
  icon: IconType;
  isActive: (path: string) => boolean;
  adminOnly?: boolean;
  /** Opens a page outside the signed-in shell (the API reference). */
  leavesShell?: boolean;
}

interface NavSection {
  /** A heading for the group, e.g. "Activity"; none for the top items. */
  label?: string;
  items: NavItem[];
  adminOnly?: boolean;
  /** Pushed to the bottom of the sidebar. */
  atBottom?: boolean;
}

const under = (prefix: string) => (path: string) =>
  path === prefix || path.startsWith(`${prefix}/`);

/**
 * Sidebar items in the order of docs/architecture/07-admin-panel.md; only screens
 * that exist. Non-admins get Maps, Layers, My exports, Access › API keys, Settings ›
 * Account and the API reference (D-085, D-100). A section with no item left for the
 * user is not shown.
 */
const NAV: NavSection[] = [
  {
    items: [
      {
        label: "Maps",
        href: "/",
        icon: LuMap,
        isActive: (path) => path === "/" || under("/maps")(path),
      },
      { label: "Layers", href: "/layers", icon: LuLayers, isActive: under("/layers") },
      { label: "My exports", href: "/exports", icon: LuDownload, isActive: under("/exports") },
    ],
  },
  {
    label: "Assets",
    adminOnly: true,
    items: [
      { label: "Icons", href: "/assets/icons", icon: LuShapes, isActive: under("/assets/icons") },
      { label: "Fonts", href: "/assets/fonts", icon: LuType, isActive: under("/assets/fonts") },
    ],
  },
  {
    label: "Activity",
    adminOnly: true,
    items: [
      {
        label: "Jobs",
        href: "/activity/jobs",
        icon: LuListChecks,
        isActive: under("/activity/jobs"),
      },
      {
        label: "Uploads",
        href: "/activity/uploads",
        icon: LuFileUp,
        isActive: under("/activity/uploads"),
      },
    ],
  },
  {
    label: "Access",
    items: [
      {
        label: "Users",
        href: "/access/users",
        icon: LuUsers,
        isActive: under("/access/users"),
        adminOnly: true,
      },
      {
        label: "Roles",
        href: "/access/roles",
        icon: LuShieldCheck,
        isActive: under("/access/roles"),
        adminOnly: true,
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
        label: "Basemaps",
        href: "/settings/basemaps",
        icon: LuGlobe,
        isActive: under("/settings/basemaps"),
        adminOnly: true,
      },
      {
        label: "Catalogue",
        href: "/settings/catalogue",
        icon: LuCompass,
        isActive: under("/settings/catalogue"),
        adminOnly: true,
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

  return (
    <Tooltip.Provider delay={300}>
      <div className="flex min-h-screen flex-col bg-neutral-50 text-sm text-neutral-900 md:h-screen md:flex-row">
        <header className="flex shrink-0 items-center gap-2 border-b border-neutral-200 bg-neutral-100 px-3 py-2 md:hidden">
          <IconButton label="Open menu" onClick={() => setDrawerOpen(true)}>
            <LuMenu className="size-5" aria-hidden />
          </IconButton>
          <Link
            href="/"
            aria-label={`${APP_NAME} home`}
            className="rounded-md focus-visible:outline-2 focus-visible:outline-primary-600"
          >
            <Logo className="h-7 w-auto" />
          </Link>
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
            {children}
          </main>
        ) : (
          <main className="relative min-w-0 flex-1 overflow-y-auto">
            <div className="p-6 md:p-8">{children}</div>
          </main>
        )}
        <Toaster />
      </div>
    </Tooltip.Provider>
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

  const sections = NAV.filter((section) => !section.adminOnly || user.isAdmin)
    .map((section) => ({
      ...section,
      items: section.items.filter((item) => !item.adminOnly || user.isAdmin),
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
        <Link
          href="/"
          aria-label={`${APP_NAME} home`}
          className="rounded-md px-1 focus-visible:outline-2 focus-visible:outline-primary-600"
        >
          {collapsed ? <LogoMark label="" className="size-8" /> : <Logo className="h-8 w-auto" />}
        </Link>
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
        <ThemeButton collapsed={collapsed} />
        <WithTooltip label="Sign out" show={collapsed}>
          <button
            type="button"
            disabled={signingOut}
            aria-busy={signingOut || undefined}
            aria-label={collapsed ? "Sign out" : undefined}
            onClick={handleSignOut}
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
          </button>
        </WithTooltip>
      </div>
    </div>
  );
}

/** Cycles the theme: System → Light → Dark (D-115). The Account page has the full picker. */
function ThemeButton({ collapsed }: { collapsed: boolean }) {
  const choice = useTheme((state) => state.choice);
  const cycle = useTheme((state) => state.cycle);
  const Icon = THEME_ICONS[choice];
  const label = `Theme: ${themeLabel(choice)}`;
  return (
    <WithTooltip label={`${label} (click to change)`} show={collapsed}>
      <button
        type="button"
        onClick={cycle}
        aria-label={`${label}. Change theme`}
        className={cx(
          "mb-1 flex w-full items-center gap-2 rounded-md py-1.5 font-medium text-neutral-700",
          collapsed ? "justify-center px-0" : "px-3",
          "hover:bg-neutral-200 hover:text-neutral-900 focus-visible:outline-2 focus-visible:outline-primary-600",
        )}
      >
        <Icon className="size-4 shrink-0" aria-hidden />
        {!collapsed && label}
      </button>
    </WithTooltip>
  );
}

function NavLink({
  item,
  active,
  collapsed,
}: {
  item: NavItem;
  active: boolean;
  collapsed: boolean;
}) {
  const Icon = item.icon;
  return (
    <li>
      <WithTooltip label={item.label} show={collapsed}>
        <Link
          href={item.href}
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
      </WithTooltip>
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
    <WithTooltip label={hint ? `${label} (${hint})` : label} show>
      <button
        type="button"
        aria-label={label}
        aria-keyshortcuts={keyShortcuts}
        onClick={onClick}
        className="inline-flex size-8 items-center justify-center rounded-md text-neutral-600 hover:bg-neutral-200 hover:text-neutral-900 focus-visible:outline-2 focus-visible:outline-primary-600"
      >
        {children}
      </button>
    </WithTooltip>
  );
}

/** Wraps a link or button in a tooltip to its right when `show`; otherwise renders it as is. */
function WithTooltip({
  label,
  show,
  children,
}: {
  label: string;
  show: boolean;
  children: ReactElement;
}) {
  if (!show) return children;
  return (
    <Tooltip.Root>
      <Tooltip.Trigger render={children} />
      <Tooltip.Portal>
        <Tooltip.Positioner side="right" sideOffset={8}>
          <Tooltip.Popup className="rounded-md bg-neutral-900 px-2 py-1 text-xs font-medium text-neutral-50 shadow-md">
            {label}
          </Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}
