import type { ReactNode } from "react";
import { useState } from "react";
import type { IconType } from "react-icons";
import {
  LuBookOpen,
  LuDownload,
  LuFileUp,
  LuGlobe,
  LuKeyRound,
  LuLayers,
  LuListChecks,
  LuLogOut,
  LuMap,
  LuShapes,
  LuShieldCheck,
  LuType,
  LuUserRound,
  LuUsers,
} from "react-icons/lu";
import { Link, useLocation } from "wouter";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { useSession } from "../auth/session.ts";
import { Logo, LogoMark } from "../brand/Logo.tsx";
import { APP_NAME } from "../brand/name.ts";
import { Badge, Button } from "../ui/index.tsx";
import { Toaster } from "../ui/toast.tsx";

interface NavItem {
  label: string;
  href: string;
  icon: IconType;
  isActive: (path: string) => boolean;
  adminOnly?: boolean;
}

interface NavSection {
  /** A heading for the group, e.g. "Activity"; none for the top items. */
  label?: string;
  items: NavItem[];
  adminOnly?: boolean;
}

const under = (prefix: string) => (path: string) =>
  path === prefix || path.startsWith(`${prefix}/`);

/**
 * Sidebar items in the order of docs/architecture/07-admin-panel.md; only screens
 * that exist. Non-admins get Maps, Layers, My exports, Access › API keys and Account
 * (D-085, D-100).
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
    adminOnly: true,
    items: [
      {
        label: "Basemaps",
        href: "/settings/basemaps",
        icon: LuGlobe,
        isActive: under("/settings/basemaps"),
      },
    ],
  },
  {
    items: [{ label: "Account", href: "/account", icon: LuUserRound, isActive: under("/account") }],
  },
  {
    // Public, outside the shell (D-108); it opens in the same tab and links back.
    items: [
      { label: "API reference", href: "/docs/api", icon: LuBookOpen, isActive: under("/docs/api") },
    ],
  },
];

/** Screens that fill the content area edge to edge (the map editor), without padding or scrolling. */
const isFullBleed = (path: string) => /^\/maps\/[^/]+$/.test(path);

/** The signed-in frame: sidebar (a top bar below md) and the scrolling content area. */
export function AppShell({ children }: { children: ReactNode }) {
  const [location] = useLocation();
  const user = useCurrentUser();
  const { signOut } = useSession();
  const [signingOut, setSigningOut] = useState(false);
  const [signOutFailed, setSignOutFailed] = useState(false);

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

  return (
    <div className="flex min-h-screen flex-col bg-gray-50 text-sm text-gray-900 md:h-screen md:flex-row">
      <aside className="flex shrink-0 flex-row items-center gap-4 border-b border-gray-200 bg-gray-100 px-4 py-2 md:w-56 md:flex-col md:items-stretch md:gap-0 md:border-r md:border-b-0 md:p-0">
        <Link
          href="/"
          aria-label={`${APP_NAME} home`}
          className="shrink-0 rounded-md focus-visible:outline-2 focus-visible:outline-blue-600 md:mx-3 md:mt-4 md:mb-3 md:px-2"
        >
          <LogoMark label="" className="size-8 md:hidden" />
          <Logo className="hidden h-8 w-auto md:block" />
        </Link>
        <nav aria-label="Main" className="flex-1 md:px-3">
          <ul className="flex flex-row gap-1 md:flex-col">
            {NAV.filter((section) => !section.adminOnly || user.isAdmin).map((section, index) => (
              <li
                key={section.label ?? `section-${index}`}
                className={`contents md:block ${!section.label && index > 0 ? "md:pt-4" : ""}`}
              >
                {section.label && (
                  <p
                    id={`nav-${section.label}`}
                    className="hidden px-3 pt-4 pb-1 text-xs font-medium tracking-wide text-gray-500 uppercase md:block"
                  >
                    {section.label}
                  </p>
                )}
                <ul
                  className="contents md:flex md:flex-col md:gap-1"
                  aria-labelledby={section.label ? `nav-${section.label}` : undefined}
                >
                  {section.items
                    .filter((item) => !item.adminOnly || user.isAdmin)
                    .map((item) => (
                      <NavLink key={item.href} item={item} active={item.isActive(location)} />
                    ))}
                </ul>
              </li>
            ))}
          </ul>
        </nav>
        <div className="flex items-center gap-2 md:flex-col md:items-stretch md:gap-2 md:border-t md:border-gray-200 md:p-4">
          <div className="hidden min-w-0 md:block">
            <p className="truncate font-medium text-gray-900" title={user.name}>
              {user.name || user.email}
            </p>
            {user.name && (
              <p className="truncate text-xs text-gray-500" title={user.email}>
                {user.email}
              </p>
            )}
            <div className="mt-1.5">
              <Badge tone={user.isAdmin ? "blue" : "gray"}>{user.roleName}</Badge>
            </div>
          </div>
          {signOutFailed && (
            <p role="alert" className="text-xs text-red-600">
              Signing out failed. Try again.
            </p>
          )}
          <Button
            variant="ghost"
            busy={signingOut}
            onClick={handleSignOut}
            className="md:justify-start"
          >
            {!signingOut && <LuLogOut className="size-4" aria-hidden />}
            Sign out
          </Button>
        </div>
      </aside>
      {/* relative: absolutely positioned content (sr-only labels, overlays) stays
          inside this scroll area instead of stretching the whole page. */}
      {isFullBleed(location) ? (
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
  );
}

function NavLink({ item, active }: { item: NavItem; active: boolean }) {
  const Icon = item.icon;
  return (
    <li>
      <Link
        href={item.href}
        aria-current={active ? "page" : undefined}
        className={
          "relative flex items-center gap-2 rounded-md px-3 py-1.5 font-medium " +
          "focus-visible:outline-2 focus-visible:outline-blue-600 " +
          (active
            ? "bg-white text-blue-700 shadow-sm before:absolute before:inset-y-1.5 before:left-0 before:w-[3px] before:rounded-full before:bg-accent"
            : "text-gray-700 hover:bg-gray-200 hover:text-gray-900")
        }
      >
        <Icon className="size-4 shrink-0" aria-hidden />
        {item.label}
      </Link>
    </li>
  );
}
