/**
 * The command palette (D-145): Ctrl/Cmd+K, or `/` outside a text field, opens it
 * from anywhere in the shell. It finds pages, actions, and the user's layers,
 * maps, users and jobs, and goes there on Enter. `CommandPalette` is mounted
 * once by AppShell; `PaletteTrigger` is the sidebar's search button.
 *
 * Built on Base UI Dialog and an inline Base UI Autocomplete: the list is the
 * combobox's listbox, so arrows, Enter and the screen-reader wiring come from
 * Base UI. The palette ranks its own items, so Base UI's filter is off.
 */

import { Autocomplete } from "@base-ui/react/autocomplete";
import { Button as BaseButton } from "@base-ui/react/button";
import { Dialog } from "@base-ui/react/dialog";
import { useEffect, useMemo, useState } from "react";
import type { IconType } from "react-icons";
import {
  LuBriefcase,
  LuClock,
  LuCornerDownLeft,
  LuFileText,
  LuLayers,
  LuMap,
  LuSearch,
  LuUserRound,
  LuUsers,
  LuZap,
} from "react-icons/lu";
import useSWR from "swr";
import { useLocation } from "wouter";
import { create } from "zustand";
import { jobTypeLabel } from "../activity/shared.tsx";
import { TEAMS_KEY, USERS_KEY } from "../api/access.ts";
import type { Job, Layer, MapSummary, TeamJson, UserJson } from "../api/types.ts";
import { can, canAddData } from "../auth/can.ts";
import { useCurrentUser } from "../auth/RequireSession.tsx";
import { useSession } from "../auth/session.ts";
import { isTyping } from "../layout/sidebarState.ts";
import { startTour } from "../onboarding/tour.ts";
import { useSample, useSampleDialog } from "../sample/sample.ts";
import { useTheme } from "../theme/theme.ts";
import { Tooltip } from "../ui/index.tsx";
import { SkeletonBar } from "../ui/skeleton.tsx";
import { useDebounced } from "../ui/useDebounced.ts";
import { askToLeave } from "../ui/useUnsavedChangesGuard.tsx";
import {
  PAGES,
  type PaletteGroup,
  type PaletteItem,
  rankItems,
  readRecent,
  rememberRecent,
} from "./commands.ts";

const cx = (...classes: (string | false | null | undefined)[]) => classes.filter(Boolean).join(" ");

interface PaletteState {
  open: boolean;
  setOpen: (open: boolean) => void;
  toggle: () => void;
}

/** Whether the palette is open; anything may open it, e.g. a button on the dashboard. */
export const usePalette = create<PaletteState>()((set) => ({
  open: false,
  setOpen: (open) => set({ open }),
  toggle: () => set((state) => ({ open: !state.open })),
}));

/** "⌘K" on Apple platforms, "Ctrl+K" elsewhere. */
export const paletteShortcutLabel = () =>
  /Mac|iPhone|iPad/.test(navigator.userAgent) ? "⌘K" : "Ctrl+K";

const GROUP_ICON: Record<PaletteGroup, IconType> = {
  Recent: LuClock,
  Pages: LuFileText,
  Actions: LuZap,
  Layers: LuLayers,
  Maps: LuMap,
  Users: LuUserRound,
  Teams: LuUsers,
  Jobs: LuBriefcase,
};

/** How many live results each kind shows. */
const LIMIT = 5;
const DEBOUNCE_MS = 150;

/** The sidebar's search button: "Search… ⌘K", or a search icon with a tooltip when collapsed. */
export function PaletteTrigger({ collapsed }: { collapsed: boolean }) {
  const setOpen = usePalette((state) => state.setOpen);
  const shortcut = paletteShortcutLabel();
  return (
    <Tooltip label={`Search (${shortcut})`} side="right" disabled={!collapsed}>
      <BaseButton
        type="button"
        data-tour="palette"
        aria-label={collapsed ? "Search" : undefined}
        aria-keyshortcuts="Meta+K Control+K"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
        className={cx(
          "flex items-center gap-2 rounded-md text-neutral-600 focus-visible:outline-2 focus-visible:outline-primary-600",
          collapsed
            ? "size-8 justify-center hover:bg-neutral-200 hover:text-neutral-900"
            : "w-full border border-neutral-300 bg-surface px-2.5 py-1.5 hover:border-neutral-400 hover:text-neutral-900",
        )}
      >
        <LuSearch className="size-4 shrink-0" aria-hidden />
        {!collapsed && (
          <>
            <span className="flex-1 text-left">Search…</span>
            <kbd className="rounded border border-neutral-200 bg-neutral-50 px-1.5 font-sans text-xs text-neutral-500">
              {shortcut}
            </kbd>
          </>
        )}
      </BaseButton>
    </Tooltip>
  );
}

/** The palette's dialog and its keyboard shortcuts; mount once, inside the router and the session. */
export function CommandPalette() {
  const open = usePalette((state) => state.open);
  const setOpen = usePalette((state) => state.setOpen);
  const toggle = usePalette((state) => state.toggle);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase();
      // Ctrl/Cmd+K works in text fields too, as in most apps.
      if (key === "k" && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
        event.preventDefault();
        toggle();
        return;
      }
      if (
        key === "/" &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !isTyping(event.target) &&
        !usePalette.getState().open
      ) {
        event.preventDefault();
        setOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggle, setOpen]);

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/30 motion-safe:transition-opacity data-[ending-style]:opacity-0 data-[starting-style]:opacity-0" />
        <Dialog.Popup
          aria-label="Command palette"
          className="fixed top-[12vh] left-1/2 z-50 flex max-h-[70vh] w-[min(40rem,calc(100vw-2rem))] -translate-x-1/2 flex-col overflow-hidden rounded-lg border border-neutral-200 bg-surface text-sm text-neutral-900 shadow-2xl outline-none"
        >
          {open && <PaletteBody onClose={() => setOpen(false)} />}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

interface ItemGroup {
  group: PaletteGroup;
  items: PaletteItem[];
}

const searchKey = (path: string, q: string) =>
  `${path}?${new URLSearchParams({ q, limit: String(LIMIT) })}`;

const SWR_OPTIONS = { keepPreviousData: true } as const;

function PaletteBody({ onClose }: { onClose: () => void }) {
  const user = useCurrentUser();
  const admin = can(user, "administer");
  const [, navigate] = useLocation();
  const { signOut } = useSession();
  const setTheme = useTheme((state) => state.setChoice);
  const [query, setQuery] = useState("");
  const q = useDebounced(query.trim(), DEBOUNCE_MS);
  const searching = q.length > 0;

  const layers = useSWR<{ layers: Layer[] }>(
    searching ? searchKey("/api/layers", q) : null,
    SWR_OPTIONS,
  );
  const jobs = useSWR<{ jobs: Job[] }>(
    searching && can(user, "manage_layers") ? searchKey("/api/jobs", q) : null,
    SWR_OPTIONS,
  );
  // Maps, users and teams have no server search; their lists are small and loaded once.
  const maps = useSWR<{ maps: MapSummary[] }>(searching ? "/api/maps" : null, SWR_OPTIONS);
  const users = useSWR<{ users: UserJson[] }>(searching && admin ? USERS_KEY : null, SWR_OPTIONS);

  const teams = useSWR<{ teams: TeamJson[] }>(searching && admin ? TEAMS_KEY : null, SWR_OPTIONS);

  const { sample } = useSample();
  const showSample = useSampleDialog((state) => state.show);

  const pending =
    query.trim() !== q ||
    (searching && [layers, jobs, maps, users, teams].some((result) => result.isLoading));

  const actions = useMemo<PaletteItem[]>(
    () => [
      {
        id: "action:new-layer",
        group: "Actions",
        label: "New layer",
        keywords: "add register postgis table",
        href: "/layers/new",
        needs: "administer",
      },
      {
        id: "action:upload",
        group: "Actions",
        label: "Upload data",
        keywords: "file geojson geopackage shapefile csv tiff",
        href: "/layers/new?source=upload",
        needs: "manage_layers",
      },
      {
        id: "action:empty-layer",
        group: "Actions",
        label: "New empty layer",
        keywords: "add create draw blank start",
        href: "/layers/new?source=empty",
        needs: "manage_layers",
      },
      // The dialog says how far a load is, and that there is some already.
      ...(canAddData(user) && (!sample || sample.state === "loading" || sample.state === "failed")
        ? [
            {
              id: "action:sample",
              group: "Actions" as const,
              label: "Try it with sample data",
              keywords: "demo example test start map earthquakes",
              run: () => showSample("load"),
            },
          ]
        : []),
      ...(sample
        ? [
            {
              id: "action:remove-sample",
              group: "Actions" as const,
              label: "Remove the sample data",
              keywords: "delete demo example clean up",
              run: () => showSample("remove"),
            },
          ]
        : []),
      {
        id: "action:add-user",
        group: "Actions",
        label: "Invite user",
        keywords: "add person account",
        href: "/access/users?add=1",
        needs: "administer",
      },
      {
        id: "action:new-team",
        group: "Actions",
        label: "New team",
        keywords: "add create group",
        href: "/access/teams?add=1",
        needs: "administer",
      },
      {
        id: "action:new-webhook",
        group: "Actions",
        label: "New webhook",
        keywords: "add create integration",
        href: "/settings/webhooks?add=1",
        needs: "administer",
      },
      {
        id: "action:theme-light",
        group: "Actions",
        label: "Switch to light theme",
        keywords: "appearance colour mode",
        run: () => setTheme("light"),
      },
      {
        id: "action:theme-dark",
        group: "Actions",
        label: "Switch to dark theme",
        keywords: "appearance colour mode night",
        run: () => setTheme("dark"),
      },
      {
        id: "action:theme-system",
        group: "Actions",
        label: "Use the system theme",
        keywords: "appearance colour mode auto",
        run: () => setTheme("system"),
      },
      {
        id: "action:tour",
        group: "Actions",
        label: "Take the tour",
        keywords: "help onboarding guide introduction",
        run: () => startTour(user),
      },
      {
        id: "action:sign-out",
        group: "Actions",
        label: "Sign out",
        keywords: "log out logout",
        run: () => askToLeave(() => void signOut().catch(() => {})),
      },
    ],
    [setTheme, signOut, user, sample, showSample],
  );

  const groups = useMemo<ItemGroup[]>(() => {
    const allowed = (item: PaletteItem) => !item.needs || can(user, item.needs);
    if (!query.trim()) {
      const start: ItemGroup[] = [
        { group: "Recent", items: readRecent() },
        { group: "Pages", items: PAGES.filter(allowed) },
        { group: "Actions", items: actions.filter(allowed) },
      ];
      return start.filter((entry) => entry.items.length > 0);
    }
    const needle = q.toLowerCase();
    const live: ItemGroup[] = searching
      ? [
          {
            group: "Layers",
            items: (layers.data?.layers ?? []).slice(0, LIMIT).map((layer) => ({
              id: `layer:${layer.id}`,
              group: "Layers" as const,
              label: layer.title,
              hint: layer.slug,
              href: `/layers/${layer.id}`,
            })),
          },
          {
            group: "Maps",
            items: (maps.data?.maps ?? [])
              .filter((map) => map.title.toLowerCase().includes(needle))
              .slice(0, LIMIT)
              .map((map) => ({
                id: `map:${map.id}`,
                group: "Maps" as const,
                label: map.title,
                href: `/maps/${map.id}`,
              })),
          },
          {
            group: "Users",
            items: (admin ? (users.data?.users ?? []) : [])
              .filter((person) => `${person.name} ${person.email}`.toLowerCase().includes(needle))
              .slice(0, LIMIT)
              .map((person) => ({
                id: `user:${person.id}`,
                group: "Users" as const,
                label: person.name,
                hint: person.email,
                href: `/access/users?q=${encodeURIComponent(person.email)}`,
              })),
          },
          {
            group: "Teams",
            items: (admin ? (teams.data?.teams ?? []) : [])
              .filter((team) => team.name.toLowerCase().includes(needle))
              .slice(0, LIMIT)
              .map((team) => ({
                id: `team:${team.id}`,
                group: "Teams" as const,
                label: team.name,
                hint: team.description ?? undefined,
                href: `/access/teams/${team.id}`,
              })),
          },
          {
            group: "Jobs",
            items: (admin ? (jobs.data?.jobs ?? []) : []).slice(0, LIMIT).map((job) => ({
              id: `job:${job.id}`,
              group: "Jobs" as const,
              label: job.subject
                ? `${jobTypeLabel(job.type)}: ${job.subject}`
                : jobTypeLabel(job.type),
              hint: job.status,
              href: `/jobs/${job.id}`,
            })),
          },
        ]
      : [];
    const all: ItemGroup[] = [
      { group: "Pages", items: rankItems(PAGES.filter(allowed), query) },
      { group: "Actions", items: rankItems(actions.filter(allowed), query) },
      ...live,
    ];
    return all.filter((entry) => entry.items.length > 0);
  }, [
    query,
    q,
    searching,
    admin,
    actions,
    layers.data,
    maps.data,
    users.data,
    teams.data,
    jobs.data,
    user,
  ]);

  const choose = (item: PaletteItem) => {
    onClose();
    if (item.href) {
      const { href } = item;
      rememberRecent(item);
      // The API reference is outside the signed-in app (D-108).
      // Leaving the page for it, the browser asks what would be lost.
      if (href === "/docs/api") window.location.assign(href);
      else askToLeave(() => navigate(href), href);
    } else {
      item.run?.();
    }
  };

  const empty = groups.length === 0;

  return (
    <Autocomplete.Root
      inline
      open
      items={groups}
      filter={null}
      value={query}
      onValueChange={(value, details) => {
        // Choosing an item would copy its label into the field; the palette closes instead.
        if (details.reason === "item-press") return;
        setQuery(value);
      }}
      itemToStringValue={(item: PaletteItem) => item.label}
      autoHighlight="always"
    >
      <div className="flex items-center gap-2 border-b border-neutral-200 px-3">
        <LuSearch className="size-4 shrink-0 text-neutral-500" aria-hidden />
        <Autocomplete.Input
          aria-label="Search pages, layers, maps and actions"
          placeholder="Search pages, layers, maps, actions…"
          className="h-12 w-full bg-transparent text-base text-neutral-900 outline-none placeholder:text-neutral-400"
        />
        {pending && (
          <span className="shrink-0 text-xs text-neutral-500" role="status">
            Searching…
          </span>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {empty &&
          (pending ? (
            <div className="flex flex-col gap-2 p-2" aria-hidden>
              <SkeletonBar className="h-6 w-2/3" />
              <SkeletonBar className="h-6 w-1/2" />
              <SkeletonBar className="h-6 w-3/5" />
            </div>
          ) : (
            <p className="px-3 py-8 text-center text-neutral-500">
              Nothing matches “{query.trim()}”.
            </p>
          ))}
        <Autocomplete.List className={empty ? "hidden" : undefined}>
          {(entry: ItemGroup) => (
            <Autocomplete.Group key={entry.group} items={entry.items} className="mb-2 last:mb-0">
              <Autocomplete.GroupLabel className="px-2 pt-1 pb-1 text-xs font-medium tracking-wide text-neutral-500 uppercase">
                {entry.group}
              </Autocomplete.GroupLabel>
              <Autocomplete.Collection>
                {(item: PaletteItem) => <PaletteRow key={item.id} item={item} onChoose={choose} />}
              </Autocomplete.Collection>
            </Autocomplete.Group>
          )}
        </Autocomplete.List>
      </div>
      <div className="flex shrink-0 items-center gap-4 border-t border-neutral-200 px-3 py-2 text-xs text-neutral-500">
        <span>↑ ↓ to move</span>
        <span className="inline-flex items-center gap-1">
          <LuCornerDownLeft className="size-3" aria-hidden /> to open
        </span>
        <span>Esc to close</span>
      </div>
    </Autocomplete.Root>
  );
}

function PaletteRow({
  item,
  onChoose,
}: {
  item: PaletteItem;
  onChoose: (item: PaletteItem) => void;
}) {
  const Icon = GROUP_ICON[item.group];
  return (
    <Autocomplete.Item
      value={item}
      onClick={() => onChoose(item)}
      className="flex cursor-default items-center gap-3 rounded-md px-2 py-2 outline-none select-none data-highlighted:bg-neutral-100 data-highlighted:text-neutral-900"
    >
      <Icon className="size-4 shrink-0 text-neutral-500" aria-hidden />
      <span className="min-w-0 flex-1 truncate">{item.label}</span>
      {item.hint && <span className="shrink-0 truncate text-xs text-neutral-500">{item.hint}</span>}
    </Autocomplete.Item>
  );
}
