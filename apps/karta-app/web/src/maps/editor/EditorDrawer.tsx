/**
 * The map editor's round buttons, in a column from the top right corner down,
 * and the drawer that each opens (D-202). One drawer is open at a time.
 *
 * A drawer is a region beside the map, not a dialog: it neither takes the focus
 * nor blocks the map. On narrow screens the buttons stand in a row at the bottom
 * and the drawer comes up above them.
 */
import { type ReactNode, useEffect, useLayoutEffect, useRef } from "react";
import type { IconType } from "react-icons";
import { LuX } from "react-icons/lu";
import { cx } from "../../layers/shared.tsx";
import { isTyping } from "../../layout/sidebarState.ts";
import { IconButton } from "../../ui/index.tsx";

/**
 * Frosted glass, for what floats over the map; solid for who asked for less transparency.
 * In the dark theme the map behind is dimmed, so that light text stays readable on it.
 */
const FROST =
  "border border-white/50 shadow-lg inset-shadow-[0_1px_0_rgb(255_255_255/0.35)] backdrop-blur-lg backdrop-saturate-150 " +
  "dark:border-white/15 dark:inset-shadow-[0_1px_0_rgb(255_255_255/0.08)] dark:backdrop-brightness-50 " +
  "[@media(prefers-reduced-transparency:reduce)]:bg-surface!";
export const GLASS = `${FROST} bg-surface/70`;
/**
 * With more of its own colour, for long text and forms. Small notes and errors have to
 * read (4.5:1) on it over any colour behind the map: red takes its stronger shade here.
 */
export const GLASS_PANEL = `${FROST} bg-surface/85 [--color-red-600:var(--color-red-700)]`;

export interface DrawerDef<Id extends string> {
  id: Id;
  label: string;
  icon: IconType;
  /** Something in it has to be put right before the map can be saved. */
  problem?: boolean;
}

/** A dialog or a menu is open: its keys are its own. */
const busyElsewhere = () =>
  document.querySelector("[role=dialog], [role=alertdialog], [role=menu], [role=listbox]") !== null;

export function EditorRail<Id extends string>({
  drawers,
  open,
  onOpen,
}: {
  drawers: readonly DrawerDef<Id>[];
  open: Id | null;
  onOpen: (id: Id | null) => void;
}) {
  const latest = useRef({ drawers, open, onOpen });
  latest.current = { drawers, open, onOpen };
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented) return;
      if (busyElsewhere()) return;
      const { drawers, open, onOpen } = latest.current;
      if (event.key === "Escape" && open !== null) {
        onOpen(null);
        return;
      }
      if (isTyping(event.target)) return;
      const chosen = /^[1-9]$/.test(event.key) ? drawers[Number(event.key) - 1] : undefined;
      if (!chosen) return;
      event.preventDefault();
      onOpen(chosen.id === open ? null : chosen.id);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <nav
      aria-label="Map settings"
      className="absolute z-20 flex gap-2 max-md:inset-x-0 max-md:bottom-2 max-md:justify-center md:top-16 md:right-3 md:flex-col"
    >
      {drawers.map(({ id, label, icon: Icon, problem }, index) => {
        const pressed = id === open;
        return (
          <IconButton
            key={id}
            label={label}
            tooltipSide="left"
            aria-expanded={pressed}
            aria-controls={pressed ? `map-drawer-${id}` : undefined}
            aria-keyshortcuts={`${index + 1}`}
            aria-description={problem ? "Has something to fix" : undefined}
            onClick={() => onOpen(pressed ? null : id)}
            className={cx(
              "relative size-10 rounded-lg! p-0",
              pressed
                ? "bg-primary-600 text-on-primary shadow-lg hover:bg-primary-700 hover:text-on-primary"
                : cx(GLASS, "text-neutral-700 hover:bg-surface"),
            )}
          >
            <Icon className="size-[1.125rem]" aria-hidden />
            {problem && (
              <span
                className="absolute -top-0.5 -right-0.5 size-2.5 rounded-full bg-danger ring-2 ring-surface"
                aria-hidden
              />
            )}
          </IconButton>
        );
      })}
    </nav>
  );
}

export function EditorDrawer({
  id,
  label,
  wide = false,
  at = null,
  onClose,
  children,
}: {
  id: string;
  label: string;
  /** Which of its parts it shows, where it has several: another begins at its top. */
  at?: string | null;
  /** For the JSON and CSS editors. */
  wide?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const scrolled = useRef<HTMLDivElement>(null);
  const shown = `${id} ${at}`;
  // The place in a long list means nothing in the settings that a click in it opens.
  // biome-ignore lint/correctness/useExhaustiveDependencies: when what it shows changes
  useLayoutEffect(() => {
    if (scrolled.current) scrolled.current.scrollTop = 0;
  }, [shown]);
  return (
    <section
      id={`map-drawer-${id}`}
      data-map-drawer={wide ? "wide" : ""}
      aria-label={label}
      className={cx(
        GLASS_PANEL,
        "@container absolute z-20 flex flex-col overflow-hidden rounded-lg text-neutral-900",
        "max-md:inset-x-2 max-md:bottom-14 max-md:max-h-[60%]",
        "md:top-16 md:right-16 md:max-h-[calc(100%-6.5rem)] md:max-w-[calc(100%-5rem)]",
        wide ? "md:w-[42rem]" : "md:w-[25rem]",
      )}
    >
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-neutral-200 py-2 pr-2 pl-4">
        <h2 className="text-sm font-semibold">{label}</h2>
        <IconButton label={`Close ${label}`} onClick={onClose}>
          <LuX className="size-4" aria-hidden />
        </IconButton>
      </header>
      {/* The padding is inside: on the scroll area it would keep sticky content off its top edge. */}
      <div ref={scrolled} className="min-h-0 flex-1 overflow-y-auto">
        <div className="p-4">{children}</div>
      </div>
    </section>
  );
}
