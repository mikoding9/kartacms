/**
 * The theme spinner (D-198): a wheel with an icon for each theme, of which only the
 * chosen one shows. A click turns it to the next: System, Light, Dark, and round again.
 *
 * The wheel's centre is the button's top right corner and its icons are 120° apart, so
 * the button, a quarter of the circle, never shows two at rest.
 */
import { Button } from "@base-ui/react/button";
import { useState } from "react";
import type { IconType } from "react-icons";
import { LuMonitor, LuMoon, LuSun } from "react-icons/lu";
import { Tooltip } from "../ui/index.tsx";
import { THEME_CHOICES, type ThemeChoice, useTheme } from "./theme.ts";

const cx = (...classes: (string | false | null | undefined)[]) => classes.filter(Boolean).join(" ");

export const THEME_ICONS: Record<ThemeChoice, IconType> = {
  system: LuMonitor,
  light: LuSun,
  dark: LuMoon,
};

const COUNT = THEME_CHOICES.length;
const STEP = 360 / COUNT;

const SHAPE = {
  /**
   * In the corner of the page. The radius, 36 px, is less than the way to the corner of
   * the content (32 px each way, so 45), so it never touches a button there.
   */
  corner: {
    button:
      "absolute top-0 right-0 z-10 size-9 rounded-bl-full border-b border-l border-neutral-300 bg-neutral-200 text-neutral-700 hover:bg-neutral-300",
    icon: "top-[calc(50%+0.9375rem)] left-[calc(50%-0.9375rem)]",
  },
  /** A plain icon button, in a bar. */
  bar: {
    button: "relative size-8 rounded-md text-neutral-600 hover:bg-neutral-200",
    icon: "top-[calc(50%+1rem)] left-[calc(50%-1rem)]",
  },
};

export function ThemeSpinner({
  shape,
  className,
}: {
  shape: keyof typeof SHAPE;
  className?: string;
}) {
  const choice = useTheme((state) => state.choice);
  const setChoice = useTheme((state) => state.setChoice);
  const index = THEME_CHOICES.findIndex(({ value }) => value === choice);
  // Counts up for ever, so that the wheel always turns the same way, also from Dark to
  // System, and when the theme is chosen elsewhere (the Account page, another spinner).
  const [turns, setTurns] = useState(index);
  const behind = (index - (turns % COUNT) + COUNT) % COUNT;
  if (behind > 0) setTurns(turns + behind);

  const current = THEME_CHOICES[index];
  const next = THEME_CHOICES[(index + 1) % COUNT];
  if (!current || !next) return null;
  return (
    <Tooltip label={`Theme: ${current.label}`} side="left">
      <Button
        type="button"
        aria-label={`Theme: ${current.label}. Switch to ${next.label}`}
        onClick={() => setChoice(next.value)}
        className={cx(
          "shrink-0 overflow-hidden hover:text-neutral-900",
          "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary-600",
          SHAPE[shape].button,
          className,
        )}
      >
        <span
          aria-hidden
          data-testid="theme-wheel"
          className="absolute -top-11 -right-11 size-22 transition-transform duration-500 ease-[cubic-bezier(0.34,1.4,0.64,1)] motion-reduce:transition-none"
          style={{ transform: `rotate(${-turns * STEP}deg)` }}
        >
          {THEME_CHOICES.map(({ value }, position) => {
            const Icon = THEME_ICONS[value];
            return (
              <span
                key={value}
                className="absolute inset-0"
                style={{ transform: `rotate(${position * STEP}deg)` }}
              >
                <Icon
                  className={cx(
                    "absolute size-4 -translate-x-1/2 -translate-y-1/2",
                    SHAPE[shape].icon,
                  )}
                />
              </span>
            );
          })}
        </span>
      </Button>
    </Tooltip>
  );
}
