/**
 * The sprite sets as the tabs of a web browser (D-198): the open one is joined to the
 * panel under it, and + at the end makes a new set. Tabs shrink as there are more, then
 * the row scrolls, and a menu lists them all. Each is a link with its own address.
 */
import { useEffect, useRef } from "react";
import { LuLoaderCircle, LuPlus, LuTriangleAlert } from "react-icons/lu";
import { Link, useLocation } from "wouter";
import { isJobActive } from "../activity/shared.tsx";
import type { SpriteSet } from "../api/types.ts";
import { cx } from "../layers/shared.tsx";
import { ActionsMenu, IconButton } from "../ui/index.tsx";

/** With more sets than this, a menu lists them too. */
export const SETS_WITHOUT_MENU = 8;

export const setHref = (set: Pick<SpriteSet, "slug">) =>
  `/assets/icons/${encodeURIComponent(set.slug)}`;

export function SetTabs({
  sets,
  current,
  count,
  onNew,
}: {
  sets: SpriteSet[];
  current: SpriteSet;
  /** The number a tab shows: its icons, or those that match a search. */
  count: (set: SpriteSet) => number;
  /** Left out for who can't make one. */
  onNew?: (() => void) | undefined;
}) {
  const [, navigate] = useLocation();
  const open = useRef<HTMLAnchorElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per set that opens.
  useEffect(() => {
    open.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [current.id]);

  return (
    <div className="relative z-10 -mb-px flex items-end gap-1 px-3">
      <nav aria-label="Sprite sets" className="min-w-0 overflow-x-auto [scrollbar-width:none]">
        <ul className="flex items-end gap-1">
          {sets.map((set) => {
            const active = set.id === current.id;
            return (
              <li key={set.id} className="w-52 min-w-36 shrink">
                <Link
                  ref={active ? open : undefined}
                  href={setHref(set)}
                  aria-current={active ? "page" : undefined}
                  title={set.name}
                  className={cx(
                    "flex h-10 items-center gap-2 rounded-t-lg border px-3 text-sm font-medium",
                    "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary-600",
                    active
                      ? "border-neutral-200 border-b-surface bg-surface text-neutral-900"
                      : "border-transparent border-b-neutral-200 text-neutral-600 hover:bg-neutral-100 hover:text-neutral-900",
                  )}
                >
                  <span className="min-w-0 flex-1 truncate">{set.name}</span>
                  <TabState set={set} />
                  <span className="text-xs text-neutral-500 tabular-nums">{count(set)}</span>
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
      {(onNew || sets.length > SETS_WITHOUT_MENU) && (
        <div className="flex h-10 shrink-0 items-center">
          {onNew && (
            <IconButton label="New sprite set" onClick={onNew}>
              <LuPlus className="size-4" aria-hidden />
            </IconButton>
          )}
          {sets.length > SETS_WITHOUT_MENU && (
            <ActionsMenu
              compact
              label="All sprite sets"
              items={sets.map((set) => ({
                key: set.id,
                label: set.name,
                onSelect: () => navigate(setHref(set)),
              }))}
            />
          )}
        </div>
      )}
    </div>
  );
}

/** A build that runs or failed, also on a tab that isn't open. */
function TabState({ set: { job } }: { set: SpriteSet }) {
  if (job && isJobActive(job)) {
    return (
      <LuLoaderCircle
        role="img"
        aria-label="Being built"
        className="size-3.5 shrink-0 text-neutral-500 motion-safe:animate-spin"
      />
    );
  }
  if (job?.status === "failed") {
    return (
      <LuTriangleAlert
        role="img"
        aria-label="The last build failed"
        className="size-3.5 shrink-0 text-danger"
      />
    );
  }
  return null;
}
